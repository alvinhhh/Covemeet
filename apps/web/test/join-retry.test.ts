import assert from "node:assert/strict";
import test from "node:test";
import { api, ApiError, meetingPath, retryAfterMs } from "../src/api";
import {
  JOIN_ATTEMPTS,
  joinRetryDelay,
  retryGuestJoin,
  retryMediaGrant,
  waitForJoinRetry,
} from "../src/join-retry";

const signal = () => new AbortController().signal;
const busy = (delay?: number) =>
  new ApiError("Password verification is busy. Try again shortly.", 429, delay);

test("media grants recover briefly without ignoring a retry deadline", async () => {
  const delays: number[] = [];
  const result = await retryMediaGrant(
    async () => {
      if (!delays.length) throw new ApiError("Unavailable", 503, 1200);
      if (delays.length === 1) throw new TypeError("Connection lost");
      return "fresh";
    },
    signal(),
    async (ms) => { delays.push(ms); },
    () => 0.5,
  );
  assert.equal(result, "fresh");
  assert.deepEqual(delays, [1200, 1500]);
  let attempts = 0;
  await assert.rejects(retryMediaGrant(async () => {
    attempts++;
    throw new ApiError("Unavailable", 502);
  }, signal(), async () => {}), /Unavailable/);
  assert.equal(attempts, 3);
});

test("media retries stop on denied access, long throttles and changed room", async () => {
  for (const status of [400, 401, 403, 404, 409, 429, 500]) {
    let attempts = 0;
    await assert.rejects(retryMediaGrant(async () => {
      attempts++;
      throw new ApiError("Denied", status, status === 429 ? 60000 : undefined);
    }, signal(), async () => assert.fail("unexpected retry")), /Denied/);
    assert.equal(attempts, 1);
  }
  const owner = new AbortController();
  let attempts = 0;
  await assert.rejects(retryMediaGrant(async () => {
    attempts++;
    throw new ApiError("Overloaded", 504);
  }, owner.signal, async () => owner.abort()), { name: "AbortError" });
  assert.equal(attempts, 1);
  const late = new AbortController();
  await assert.rejects(retryMediaGrant(async () => {
    late.abort();
    return "old token";
  }, late.signal), { name: "AbortError" });
});

test("Retry-After accepts server seconds or HTTP dates and ignores invalid values", () => {
  const now = Date.parse("2026-12-11T12:00:00Z");
  assert.equal(retryAfterMs("60", now), 60000);
  assert.equal(retryAfterMs(" 0 ", now), 0);
  assert.equal(retryAfterMs("Fri, 11 Dec 2026 12:01:00 GMT", now), 60000);
  for (const value of [
    null,
    "",
    "-1",
    "nonsense",
    "Infinity",
    "1e9",
    "Fri, 11 Dec 2026 11:00:00 GMT",
  ])
    assert.equal(retryAfterMs(value, now), undefined, String(value));
});

test("short throttling uses bounded exponential jitter and never retries access or network errors", () => {
  assert.equal(
    joinRetryDelay(busy(), 0, () => 0),
    750,
  );
  assert.equal(
    joinRetryDelay(busy(), 0, () => 1),
    1500,
  );
  assert.equal(
    joinRetryDelay(busy(), 1, () => 0.5),
    2250,
  );
  assert.equal(
    joinRetryDelay(busy(3000), 0, () => 0),
    3000,
  );
  assert.equal(
    joinRetryDelay(busy(60000), 0, () => 0),
    undefined,
  );
  assert.equal(
    joinRetryDelay(busy(), JOIN_ATTEMPTS - 1, () => 0),
    undefined,
  );
  for (const status of [400, 401, 403, 404, 409, 410, 500, 503])
    assert.equal(joinRetryDelay(new ApiError("Failure", status), 0), undefined);
  assert.equal(
    joinRetryDelay(new TypeError("Network response lost"), 0),
    undefined,
  );
});

test("guest API retry preserves request input, cookies, verification headers and cancellation", async (t) => {
  const controller = new AbortController();
  const body = { name: "Unchanged name", password: "unchanged-password" };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, init: RequestInit) => {
    assert.equal(url, "/api/meetings/ROOM%2FCODE/join");
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal && !init.signal.aborted);
    assert.equal(init.redirect, "error");
    assert.deepEqual(JSON.parse(init.body as string), body);
    assert.deepEqual(init.headers, {
      "Content-Type": "application/json",
      "X-Requested-With": "MeetingPlatform",
    });
    return ++calls === 1
      ? Response.json(
          { error: "Too many attempts" },
          { status: 429, headers: { "Retry-After": "1" } },
        )
      : Response.json({ participantId: "existing-or-new-session" });
  });
  const statuses: object[] = [];
  const waits: number[] = [];
  const result = await retryGuestJoin(
    () =>
      api(
        meetingPath("ROOM/CODE", "/join"),
        body,
        undefined,
        controller.signal,
      ),
    {
      signal: controller.signal,
      random: () => 0,
      onRetry: (status) => statuses.push(status),
      wait: async (delay, abort) => {
        waits.push(delay);
        assert.equal(abort, controller.signal);
      },
    },
  );
  assert.deepEqual(result, { participantId: "existing-or-new-session" });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1000]);
  assert.deepEqual(statuses, [{ delayMs: 1000, attempt: 2, attempts: 4 }]);
});

test("a hung meeting request times out, including after headers arrive", async (t) => {
  const deadlines: AbortController[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.ok(ms > 0 && ms <= 30000);
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (_url, init: RequestInit) => {
    requests++;
    const held = new Promise<never>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
    return requests === 1 ? held : { ok: true, json: () => held };
  });
  for (const path of ["/meetings/TEST/state", "/meetings/TEST/join"]) {
    const pending = api(path, path.endsWith("join") ? { name: "guest" } : undefined);
    await Promise.resolve();
    deadlines.at(-1)!.abort(new DOMException("deadline", "TimeoutError"));
    await assert.rejects(pending, /timed out/i);
  }
  assert.equal(requests, 2);
});

test("media reconnect recovers a truncated grant and a timed out request", async (t) => {
  let deadline: AbortController;
  t.mock.method(AbortSignal, "timeout", () => {
    deadline = new AbortController();
    return deadline.signal;
  });
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (_url, init: RequestInit) => {
    if (++attempts === 1) return new Response('{"token":');
    if (attempts === 2) {
      deadline.abort(new DOMException("deadline", "TimeoutError"));
      init.signal!.throwIfAborted();
    }
    return Response.json({ token: "fresh" });
  });
  const result = await retryMediaGrant(
    (owner) => api("/meetings/TEST/media", {}, undefined, owner),
    signal(),
    async () => {},
  );
  assert.deepEqual(result, { token: "fresh" });
  assert.equal(attempts, 3);
});

test("a timeout reading a media denial never retries the request", async (t) => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const request = t.mock.method(globalThis, "fetch", async () => ({
    ok: false,
    status: 403,
    headers: new Headers(),
    async json() {
      deadline.abort(new DOMException("deadline", "TimeoutError"));
      throw deadline.signal.reason;
    },
  }));
  await assert.rejects(
    retryMediaGrant(
      (owner) => api("/meetings/TEST/media", {}, undefined, owner),
      signal(),
      async () => assert.fail("must respect the denial"),
    ),
    { status: 403 },
  );
  assert.equal(request.mock.callCount(), 1);
});

test("losing a response never returns a false success or repeats a write", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => new Response("{"));
  await assert.rejects(api("/meetings/TEST/end", {}), /incomplete/i);
  assert.equal(request.mock.callCount(), 1);
});

test("leaving the page still cancels the current API request", async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async (_url, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    }));
  const pending = api("/meetings/TEST/state", undefined, undefined, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("persistent busy responses stop after four attempts with bounded total wait", async () => {
  let calls = 0;
  const waits: number[] = [];
  await assert.rejects(
    retryGuestJoin(
      async () => {
        calls++;
        throw busy();
      },
      {
        signal: signal(),
        onRetry() {},
        random: () => 0,
        wait: async (delay) => {
          waits.push(delay);
        },
      },
    ),
    { status: 429 },
  );
  assert.equal(calls, 4);
  assert.deepEqual(waits, [750, 1500, 3000]);
  assert.ok(waits.reduce((sum, wait) => sum + wait, 0) <= 10000);
});

test("long cooldowns stop immediately for manual retry and retain server retry time", async () => {
  const error = busy(60000);
  let calls = 0,
    waits = 0,
    statuses = 0;
  await assert.rejects(
    retryGuestJoin(
      async () => {
        calls++;
        throw error;
      },
      {
        signal: signal(),
        onRetry() {
          statuses++;
        },
        wait: async () => {
          waits++;
        },
      },
    ),
    (failure) => failure === error && error.retryAfterMs === 60000,
  );
  assert.equal(calls, 1);
  assert.equal(waits, 0);
  assert.equal(statuses, 0);
});

test("access rejection and an uncertain network result never trigger another password attempt", async () => {
  for (const error of [
    new ApiError("Invalid credentials", 403),
    new ApiError("Meeting full", 409),
    new ApiError("Meeting ended", 410),
    new TypeError("Connection lost"),
  ]) {
    let calls = 0;
    await assert.rejects(
      retryGuestJoin(
        async () => {
          calls++;
          throw error;
        },
        {
          signal: signal(),
          onRetry() {
            assert.fail("must not retry");
          },
        },
      ),
      (failure) => failure === error,
    );
    assert.equal(calls, 1);
  }
});

test("canceling route or form work clears the retry timer before another request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  let calls = 0,
    retrying!: () => void;
  const scheduled = new Promise<void>((resolve) => {
    retrying = resolve;
  });
  const pending = retryGuestJoin(
    async () => {
      calls++;
      throw busy();
    },
    {
      signal: controller.signal,
      random: () => 0,
      onRetry: () => retrying(),
    },
  );
  await scheduled;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  t.mock.timers.tick(60000);
  assert.equal(calls, 1);
});

test("abandoned requests cannot report late success or schedule another retry", async () => {
  for (const succeed of [true, false]) {
    const controller = new AbortController();
    let complete!: () => void;
    const gate = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const pending = retryGuestJoin(
      async () => {
        await gate;
        if (!succeed) throw busy();
        return "late-success";
      },
      {
        signal: controller.signal,
        onRetry() {
          assert.fail("must not retry abandoned request");
        },
      },
    );
    controller.abort();
    complete();
    await assert.rejects(pending, { name: "AbortError" });
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    retryGuestJoin(
      async () => {
        assert.fail("must not send abandoned request");
      },
      {
        signal: controller.signal,
        onRetry() {},
      },
    ),
    { name: "AbortError" },
  );
  assert.throws(() => waitForJoinRetry(1000, controller.signal), {
    name: "AbortError",
  });
});
