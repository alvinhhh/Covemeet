import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Config, MeetingState } from "../src/api.ts";
import { newestMeetingState } from "../src/hand-controls.tsx";
import { observeMeetingPoll } from "../src/meeting-poll.ts";

const config: Config = {
  edition: "self-hosted",
  brandName: "Meeting",
  recordingAvailable: false,
  mediaAvailable: false,
  phoneAvailable: false,
  creationRequiresKey: false,
};
const fixture = (revision = 1): MeetingState => ({
  revision,
  meeting: {
    code: "local",
    title: "Local",
    mode: "meeting",
    locked: false,
    ended: false,
    attendeeCount: 1,
    recordingAllowed: false,
    createdAt: "2026-01-01T00:00:00Z",
  },
  me: {
    id: "local-guest",
    name: "Guest",
    role: "participant",
    status: "admitted",
    audioAllowed: false,
    videoAllowed: false,
    screenShareAllowed: false,
    mediaVersion: 1,
    breakoutId: null,
    transport: "browser",
  },
  participants: [],
  messages: [],
  recordings: [],
});
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  });
  const connection = new EventTarget();
  const requests: {
    signal: AbortSignal;
    resolve: (response: Response) => void;
    reject: (error: Error) => void;
  }[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    (_path: unknown, options: RequestInit) =>
      new Promise<Response>((resolve, reject) =>
        requests.push({
          signal: options.signal!,
          resolve,
          reject,
        }),
      ),
  );
  let current: MeetingState | undefined;
  let error = "";
  let needsJoin = 0;
  const stop = observeMeetingPoll(
    "local",
    config,
    {
      state: (data) => {
        current = newestMeetingState(current, data);
      },
      needsJoin: () => {
        needsJoin++;
        current = undefined;
      },
      error: (message) => {
        error = message;
      },
      available: () => {},
    },
    { visibility: visibility as unknown as Document, connection },
  );
  t.after(stop);
  const reply = async (index: number, state: MeetingState) => {
    requests[index].resolve(Response.json(state));
    await flush();
  };
  return {
    visibility,
    connection,
    requests,
    stop,
    reply,
    get current() {
      return current;
    },
    get error() {
      return error;
    },
    get needsJoin() {
      return needsJoin;
    },
  };
}

test("returning to a visible page replaces a stalled poll and ignores its late response", async (t) => {
  const run = setup(t);
  run.visibility.visibilityState = "hidden";
  run.visibility.dispatchEvent(new Event("visibilitychange"));
  assert.equal(run.requests.length, 1);
  run.visibility.visibilityState = "visible";
  run.visibility.dispatchEvent(new Event("visibilitychange"));
  assert.equal(run.requests.length, 2);
  assert.equal(run.requests[0].signal.aborted, true);
  const ended = fixture(3);
  ended.meeting.ended = true;
  await run.reply(1, ended);
  await run.reply(0, fixture(1));
  assert.equal(run.current?.meeting.ended, true);
  assert.equal(run.current?.revision, 3);
});

test("network recovery refreshes immediately and ignores an abandoned auth error", async (t) => {
  const run = setup(t);
  run.connection.dispatchEvent(new Event("online"));
  assert.equal(run.requests.length, 2);
  assert.equal(run.requests[0].signal.aborted, true);
  await run.reply(1, fixture(4));
  run.requests[0].resolve(Response.json({ error: "Expired" }, { status: 401 }));
  await flush();
  assert.equal(run.current?.revision, 4);
  assert.equal(run.needsJoin, 0);
  assert.equal(run.error, "");
  t.mock.timers.tick(2000);
  assert.equal(
    run.requests.length,
    3,
    "only the replacement schedules another poll",
  );
});

for (const status of [200, 401]) {
  test(`wake recovery ignores an old ${status} response whose body arrives after the replacement`, async (t) => {
    const run = setup(t);
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      },
    });
    run.requests[0].resolve(new Response(stream, { status }));
    await flush();
    run.connection.dispatchEvent(new Event("online"));
    assert.equal(run.requests[0].signal.aborted, true);
    const kicked = fixture(4);
    kicked.me.status = "kicked";
    await run.reply(1, kicked);
    body.enqueue(
      new TextEncoder().encode(
        JSON.stringify(
          status === 200 ? fixture(1) : { error: "Old session expired" },
        ),
      ),
    );
    body.close();
    await flush();
    assert.equal(run.current?.me.status, "kicked");
    assert.equal(run.current?.revision, 4);
    assert.equal(run.needsJoin, 0);
    assert.equal(run.error, "");
    t.mock.timers.tick(2000);
    assert.equal(
      run.requests.length,
      3,
      "a late body must not create another poll loop",
    );
  });
}

test("a returning guest's new lobby identity survives an older kicked-session response", async (t) => {
  const run = setup(t);
  const kicked = fixture(3);
  kicked.me.status = "kicked";
  await run.reply(0, kicked);
  t.mock.timers.tick(2000);
  run.visibility.dispatchEvent(new Event("visibilitychange"));
  assert.equal(run.requests[1].signal.aborted, true);
  const returning = fixture(4);
  returning.me.id = "returning-guest";
  returning.me.status = "waiting";
  await run.reply(2, returning);
  await run.reply(1, kicked);
  assert.equal(run.current?.me.id, "returning-guest");
  assert.equal(run.current?.me.status, "waiting");
  assert.equal(run.current?.revision, 4);
  assert.equal(run.needsJoin, 0);
});

test("visible-page recovery cancels the old timer instead of creating two poll loops", async (t) => {
  const run = setup(t);
  await run.reply(0, fixture());
  t.mock.timers.tick(1000);
  run.visibility.dispatchEvent(new Event("visibilitychange"));
  assert.equal(run.requests.length, 2);
  await run.reply(1, fixture(2));
  t.mock.timers.tick(1000);
  assert.equal(run.requests.length, 2);
  t.mock.timers.tick(1000);
  assert.equal(run.requests.length, 3);
});

for (const terminal of ["kicked", "ended"] as const) {
  test(`offline and temporary 5xx errors preserve state; confirmed ${terminal} replaces it`, async (t) => {
    const run = setup(t);
    await run.reply(0, fixture(2));
    for (const status of [0, 500, 503]) {
      t.mock.timers.tick(2000);
      const request = run.requests.at(-1)!;
      if (status === 0) request.reject(new TypeError("Offline"));
      else request.resolve(Response.json({ error: "Try later" }, { status }));
      await flush();
      assert.equal(run.current?.revision, 2);
      assert.equal(run.current?.me.status, "admitted");
      assert.equal(run.needsJoin, 0);
      assert.ok(run.error);
    }
    t.mock.timers.tick(2000);
    const final = fixture(3);
    if (terminal === "ended") final.meeting.ended = true;
    else final.me.status = "kicked";
    await run.reply(run.requests.length - 1, final);
    assert.equal(run.error, "");
    assert.equal(run.current?.meeting.ended, terminal === "ended");
    assert.equal(
      run.current?.me.status,
      terminal === "kicked" ? "kicked" : "admitted",
    );
    t.mock.timers.tick(2000);
    await run.reply(run.requests.length - 1, fixture(1));
    assert.equal(
      run.current?.revision,
      3,
      "an older snapshot cannot revive the call",
    );
  });
}

test("request deadlines retain state and continue polling after timeout", async (t) => {
  const deadlines: AbortController[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 10000);
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  const run = setup(t);
  await run.reply(0, fixture());
  t.mock.timers.tick(2000);
  const request = run.requests[1];
  request.signal.addEventListener("abort", () =>
    request.reject(request.signal.reason),
  );
  deadlines[1].abort(new DOMException("Timed out", "TimeoutError"));
  await flush();
  assert.equal(run.current?.revision, 1);
  assert.equal(run.needsJoin, 0);
  assert.equal(run.error, "The request timed out.");
  t.mock.timers.tick(2000);
  assert.equal(run.requests.length, 3);
  await run.reply(2, fixture(2));
  assert.equal(run.error, "");
});

test("unmount stops timers, wake listeners and late state responses", async (t) => {
  const run = setup(t);
  run.stop();
  assert.equal(run.requests[0].signal.aborted, true);
  await run.reply(0, fixture());
  run.visibility.dispatchEvent(new Event("visibilitychange"));
  run.connection.dispatchEvent(new Event("online"));
  t.mock.timers.tick(10000);
  assert.equal(run.requests.length, 1);
  assert.equal(run.current, undefined);
  assert.equal(run.error, "");
});

for (const status of [401, 403]) {
  test(`current ${status} response requires joining rather than retaining active call state`, async (t) => {
    const run = setup(t);
    await run.reply(0, fixture());
    t.mock.timers.tick(2000);
    run.requests[1].resolve(Response.json({ error: "Join first" }, { status }));
    await flush();
    assert.equal(run.needsJoin, 1);
    assert.equal(run.current, undefined);
  });
}
