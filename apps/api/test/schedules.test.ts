import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/server.js";
import type { Media } from "../src/media.js";
import { MemoryStore, type Meeting, type Participant } from "../src/store.js";
import { scheduleInstant } from "../src/schedules.js";
import { endMeeting } from "../src/meeting-limits.js";

const now = Date.UTC(2026, 10, 4, 12);
const origin = "https://meet.example.test";
const portal = "https://portal.example.test";
const creationKey = "schedule-creation-key-at-least-32-characters";
const fields = {
  title: "Team meeting",
  hostName: "Organizer",
  password: "meeting-password",
  mode: "meeting",
  startsAt: new Date(now).toISOString(),
  endsAt: new Date(now + 3600000).toISOString(),
  timeZone: "UTC",
};
class TestMedia implements Media {
  available = true;
  removed: string[] = [];
  failRemove = false;
  holdRemove?: () => Promise<void>;
  async token() {
    return "test-media-token";
  }
  async remove(_m: Meeting, p: Participant) {
    this.removed.push(p.id);
    if (this.failRemove) throw new Error("SFU unavailable");
    await this.holdRemove?.();
  }
  async sendReaction() {}
  async end() {}
  close() {}
}
const cookies = (response: { cookies: { name: string; value: string }[] }) =>
  response.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
async function fixture(t: TestContext, env: Record<string, string> = {}) {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const config = loadConfig({
    NODE_ENV: "test",
    EDITION: "self-hosted",
    SITE_ORIGIN: origin,
    PORTAL_ORIGIN: portal,
    SESSION_SECRET: "schedule-session-secret-at-least-32-characters",
    CREATION_KEY: creationKey,
    LIVEKIT_API_KEY: "test-key",
    LIVEKIT_API_SECRET: "schedule-media-secret-at-least-32-characters",
    RECORDING_ENABLED: "false",
    ...env,
  });
  const store = new MemoryStore(),
    media = new TestMedia();
  const app = await createApp(config, store, media);
  t.after(() => app.close());
  const request = (
    method: "GET" | "POST" | "PATCH",
    url: string,
    payload?: object,
    cookie = "",
    extra = {},
  ) =>
    app.inject({
      method,
      url,
      headers: {
        origin: url.startsWith("/api/meetings") ? origin : portal,
        "x-requested-with": "MeetingPlatform",
        cookie,
        ...extra,
      },
      ...(payload ? { payload } : {}),
    });
  async function create(changes = {}) {
    const response = await request("POST", "/api/schedules", {
      ...fields,
      creationKey,
      ...changes,
    });
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json(),
      id = body.schedule.id,
      capability = new URL(body.organizerUrl).hash.slice(1);
    const exchanged = await request(
      "POST",
      `/api/schedules/${id}/organizer-session`,
      { capability },
    );
    assert.equal(exchanged.statusCode, 200, exchanged.body);
    return {
      id,
      capability,
      cookie: cookies(exchanged),
      created: body,
      exchanged,
    };
  }
  async function start(s: Awaited<ReturnType<typeof create>>) {
    const operation = { expectedRevision: 1, requestId: randomUUID() };
    const response = await request(
      "POST",
      `/api/schedules/${s.id}/start`,
      operation,
      s.cookie,
    );
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json(),
      host = new URL(body.hostUrl),
      code = host.pathname.split("/").at(-1)!;
    return { operation, body, code, token: host.hash.slice(1) };
  }
  async function enter(code: string, token: string) {
    return request("POST", `/api/meetings/${code}/host`, { token });
  }
  return { app, config, store, media, request, create, start, enter };
}

test("schedule instants reject invalid days, gaps, missing offsets and mismatched zones; folds require the chosen offset", () => {
  for (const [value, zone] of [
    ["2026-03-08T02:30:00-08:00", "America/Los_Angeles"],
    ["2026-02-30T12:00:00Z", "UTC"],
    ["2026-11-01T01:30:00", "America/Los_Angeles"],
    ["2026-11-01T01:30:00-06:00", "America/Los_Angeles"],
    ["2026-11-04T12:00:00Z", "Invalid/Zone"],
  ])
    assert.throws(() => scheduleInstant(value!, zone!));
  assert.equal(
    scheduleInstant("2026-11-01T01:30:00-08:00", "America/Los_Angeles") -
      scheduleInstant("2026-11-01T01:30:00-07:00", "America/Los_Angeles"),
    3600000,
  );
});

test("creating a schedule has no live room, keeps secrets out of public responses and scopes the organizer cookie", async (t) => {
  const f = await fixture(t),
    s = await f.create();
  assert.equal(f.store.data.size, 0);
  assert.equal(new URL(s.created.organizerUrl).origin, portal);
  assert.equal(s.created.schedule.guestUrl, `${origin}/scheduled/${s.id}`);
  assert.equal(s.created.schedule.liveGuestUrl, null);
  assert.equal(s.exchanged.cookies[0]!.path, `/api/schedules/${s.id}`);
  assert.equal(s.exchanged.cookies[0]!.httpOnly, true);
  assert.equal(s.exchanged.cookies[0]!.secure, true);
  const stored = await f.store.getSchedule(s.id);
  assert.notEqual(stored!.organizerHash, s.capability);
  assert.notEqual(stored!.passwordHash, fields.password);
  const publicResponse = await f.request("GET", `/api/schedules/${s.id}`);
  for (const secret of [
    s.capability,
    stored!.organizerHash,
    stored!.passwordHash,
    fields.hostName,
  ])
    assert.ok(!publicResponse.body.includes(secret));
  assert.equal(
    (await f.request("GET", `/api/schedules/${s.id}/organizer`)).statusCode,
    401,
  );
  const other = await f.create();
  assert.equal(
    (
      await f.request(
        "GET",
        `/api/schedules/${other.id}/organizer`,
        undefined,
        s.cookie,
      )
    ).statusCode,
    401,
  );
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/schedules/${s.id}/start`,
        { expectedRevision: 1, requestId: randomUUID() },
        "",
        { origin: "https://foreign.example" },
      )
    ).statusCode,
    403,
  );
});

test("an open organizer page can start the meeting an hour later without reviving the original cookie", async (t) => {
  const f = await fixture(t);
  const hour = 3600000;
  const s = await f.create({
    startsAt: new Date(now + hour).toISOString(),
    endsAt: new Date(now + 2 * hour).toISOString(),
  });
  const url = `/api/schedules/${s.id}/organizer`;
  const poll = (cookie: string) => f.request("GET", url, undefined, cookie);
  assert.equal((await poll(s.cookie)).cookies.length, 0);
  t.mock.timers.setTime(now + 50 * 60000);
  const refreshed = await poll(s.cookie);
  assert.equal(refreshed.statusCode, 200);
  assert.equal(refreshed.cookies.length, 1);
  assert.equal(refreshed.cookies[0]!.httpOnly, true);
  assert.equal(refreshed.cookies[0]!.secure, true);
  assert.equal(refreshed.cookies[0]!.path, `/api/schedules/${s.id}`);
  const active = cookies(refreshed);
  assert.notEqual(active, s.cookie);
  t.mock.timers.setTime(now + hour + 1000);
  const expired = await poll(s.cookie);
  assert.equal(expired.statusCode, 401);
  assert.equal(expired.cookies.length, 0);
  const current = await poll(active);
  assert.equal(current.json().schedule.canStart, true);
  assert.equal(current.cookies.length, 0);
  await f.start({ ...s, cookie: active });
});

test("a renewed organizer session cannot outlive its link or survive recovery", async (t) => {
  const f = await fixture(t);
  const s = await f.create();
  const end = now + 70 * 60000;
  await f.store.withSchedule(s.id, (state) => {
    state.organizerExpiresAt = end;
    return { value: undefined };
  });
  const poll = (cookie: string) =>
    f.request("GET", `/api/schedules/${s.id}/organizer`, undefined, cookie);
  t.mock.timers.setTime(now + 50 * 60000);
  const refreshed = await poll(s.cookie);
  assert.equal(refreshed.cookies[0]!.maxAge, 20 * 60);
  const active = cookies(refreshed);
  t.mock.timers.setTime(end - 1000);
  assert.equal((await poll(active)).cookies.length, 0);
  const recovered = await f.request(
    "POST",
    `/api/admin/schedules/${s.id}/recover`,
    {},
    "",
    { authorization: `Bearer ${creationKey}` },
  );
  assert.equal(recovered.statusCode, 200);
  const denied = await poll(active);
  assert.equal(denied.statusCode, 401);
  assert.equal(denied.cookies.length, 0);
  const exchange = await f.request(
    "POST",
    `/api/schedules/${s.id}/organizer-session`,
    { capability: new URL(recovered.json().organizerUrl).hash.slice(1) },
  );
  assert.equal(exchange.statusCode, 200);
  t.mock.timers.setTime(end);
  assert.equal((await poll(cookies(exchange))).statusCode, 401);
});

test("calendar keeps UID, increments sequence, escapes text, and cancellation blocks Start", async (t) => {
  const f = await fixture(t),
    s = await f.create({ title: "A, B; \\ meeting\n" + "界".repeat(40) });
  const first = (await f.request("GET", `/api/schedules/${s.id}/calendar.ics`))
    .body;
  assert.match(first, /SUMMARY:A\\, B\\; \\\\ meeting\\n/);
  assert.ok(first.includes(`URL:${origin}/scheduled/`));
  for (const line of first.split("\r\n"))
    assert.ok(Buffer.byteLength(line) <= 75);
  assert.ok(!first.includes(s.capability));
  const edited = await f.request(
    "PATCH",
    `/api/schedules/${s.id}`,
    { ...fields, password: undefined, expectedRevision: 1, title: "Changed" },
    s.cookie,
  );
  assert.equal(edited.statusCode, 200, edited.body);
  assert.equal(
    (
      await f.request(
        "PATCH",
        `/api/schedules/${s.id}`,
        { ...fields, expectedRevision: 1 },
        s.cookie,
      )
    ).statusCode,
    409,
  );
  const second = (await f.request("GET", `/api/schedules/${s.id}/calendar.ics`))
    .body;
  assert.equal(first.match(/UID:[^\r]+/)![0], second.match(/UID:[^\r]+/)![0]);
  assert.match(second, /SEQUENCE:1\r\n/);
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/schedules/${s.id}/cancel`,
        { expectedRevision: 2 },
        s.cookie,
      )
    ).statusCode,
    200,
  );
  const canceled = (
    await f.request("GET", `/api/schedules/${s.id}/calendar.ics`)
  ).body;
  assert.match(canceled, /SEQUENCE:2\r\n/);
  assert.match(canceled, /STATUS:CANCELLED/);
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/schedules/${s.id}/start`,
        { expectedRevision: 3, requestId: randomUUID() },
        s.cookie,
      )
    ).statusCode,
    409,
  );
  assert.equal(f.store.data.size, 0);
});

test("server time gates Start, allows missed-window rescheduling, and enforces duration and horizon", async (t) => {
  const f = await fixture(t),
    s = await f.create({
      startsAt: new Date(now + 1000).toISOString(),
      endsAt: new Date(now + 2000).toISOString(),
    });
  const op = { expectedRevision: 1, requestId: randomUUID() };
  assert.equal(
    (
      await f.request("POST", `/api/schedules/${s.id}/start`, op, s.cookie)
    ).json().code,
    "SCHEDULE_NOT_READY",
  );
  t.mock.timers.setTime(now + 2001);
  assert.equal(
    (
      await f.request("POST", `/api/schedules/${s.id}/start`, op, s.cookie)
    ).json().code,
    "SCHEDULE_WINDOW_CLOSED",
  );
  assert.equal(
    (
      await f.request(
        "PATCH",
        `/api/schedules/${s.id}`,
        { ...fields, expectedRevision: 1 },
        s.cookie,
      )
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/schedules/${s.id}/start`,
        { ...op, expectedRevision: 2 },
        s.cookie,
      )
    ).statusCode,
    200,
  );
  for (const changes of [
    { endsAt: new Date(now + 25 * 3600000).toISOString() },
    {
      startsAt: new Date(now + 366 * 86400000).toISOString(),
      endsAt: new Date(now + 366 * 86400000 + 1000).toISOString(),
    },
  ])
    assert.equal(
      (
        await f.request("POST", "/api/schedules", {
          ...fields,
          creationKey,
          ...changes,
        })
      ).statusCode,
      400,
    );
});

test("concurrent Start and lost-response retries create one meeting without replacing an admitted host", async (t) => {
  const f = await fixture(t),
    s = await f.create({ endsAt: new Date(now + 1000).toISOString() }),
    op = { expectedRevision: 1, requestId: randomUUID() };
  const responses = await Promise.all(
    [1, 2].map(() =>
      f.request("POST", `/api/schedules/${s.id}/start`, op, s.cookie),
    ),
  );
  for (const response of responses)
    assert.equal(response.statusCode, 200, response.body);
  assert.equal(responses[0]!.json().hostUrl, responses[1]!.json().hostUrl);
  assert.equal(f.store.data.size, 1);
  const hostUrl = new URL(responses[0]!.json().hostUrl),
    code = hostUrl.pathname.split("/").at(-1)!;
  const entered = await f.enter(code, hostUrl.hash.slice(1));
  assert.equal(entered.statusCode, 200, entered.body);
  const before = await f.store.get(code);
  const retry = await f.request(
    "POST",
    `/api/schedules/${s.id}/start`,
    op,
    s.cookie,
  );
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.json().hostUrl, null);
  assert.deepEqual(
    (await f.store.get(code))!.participants,
    before!.participants,
  );
  assert.equal(f.media.removed.length, 0);
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/schedules/${s.id}/start`,
        { ...op, requestId: randomUUID() },
        s.cookie,
      )
    ).statusCode,
    409,
  );
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/schedules/${s.id}/cancel`,
        { expectedRevision: 2 },
        s.cookie,
      )
    ).statusCode,
    409,
  );
  assert.equal(
    (
      await f.request(
        "PATCH",
        `/api/schedules/${s.id}`,
        { ...fields, expectedRevision: 2 },
        s.cookie,
      )
    ).statusCode,
    409,
  );
  t.mock.timers.setTime(now + 1001);
  assert.equal(
    (await f.request("GET", `/api/schedules/${s.id}`)).json().schedule.status,
    "started",
  );
});

test("schedule ownership races keep Start, edits and cancellation consistent", async (t) => {
  for (const kind of ["cancel", "edit"] as const) {
    for (const first of ["start", "change"] as const) {
      await t.test(
        `${kind}, ${first} owns first`,
        { timeout: 5000 },
        async (t) => {
          const f = await fixture(t),
            s = await f.create();
          const operation = { expectedRevision: 1, requestId: randomUUID() };
          const original = f.store.withSchedule.bind(f.store);
          let enter!: () => void,
            release!: () => void,
            gate = true;
          const entered = new Promise<void>((resolve) => {
            enter = resolve;
          });
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          t.after(() => release());
          t.mock.method(f.store, "withSchedule", (id, change) =>
            original(id, async (state, meeting) => {
              if (gate) {
                gate = false;
                enter();
                await held;
              }
              return change(state, meeting);
            }),
          );
          const start = () =>
            f.request(
              "POST",
              `/api/schedules/${s.id}/start`,
              operation,
              s.cookie,
            );
          const change = () =>
            kind === "cancel"
              ? f.request(
                  "POST",
                  `/api/schedules/${s.id}/cancel`,
                  { expectedRevision: 1 },
                  s.cookie,
                )
              : f.request(
                  "PATCH",
                  `/api/schedules/${s.id}`,
                  {
                    ...fields,
                    password: undefined,
                    title: "Edited winner",
                    expectedRevision: 1,
                  },
                  s.cookie,
                );
          const firstRequest = first === "start" ? start() : change();
          await entered;
          const secondRequest = first === "start" ? change() : start();
          await new Promise<void>((resolve) => setImmediate(resolve));
          release();
          const responses = await Promise.all([firstRequest, secondRequest]);
          assert.deepEqual(
            responses.map((r) => r.statusCode),
            [200, 409],
          );
          const saved = (await f.store.getSchedule(s.id))!;
          const visible = (
            await f.request("GET", `/api/schedules/${s.id}`)
          ).json().schedule;
          assert.equal(saved.revision, 2);
          assert.equal(visible.revision, saved.revision);
          assert.equal(visible.status, saved.status);
          if (first === "start") {
            assert.equal(saved.status, "started");
            assert.equal(f.store.data.size, 1);
            assert.equal(
              (await f.store.get(saved.meetingCode!))!.scheduleId,
              s.id,
            );
            assert.equal(
              visible.liveGuestUrl,
              `${origin}/join/${saved.meetingCode}`,
            );
            assert.equal(
              new URL(responses[0]!.json().hostUrl).pathname,
              `/host/${saved.meetingCode}`,
            );
          } else {
            assert.equal(
              saved.status,
              kind === "cancel" ? "canceled" : "scheduled",
            );
            assert.equal(saved.meetingCode, undefined);
            assert.equal(f.store.data.size, 0);
            assert.equal(visible.liveGuestUrl, null);
            if (kind === "edit") assert.equal(saved.title, "Edited winner");
          }
        },
      );
    }
  }
});

test("a lost post-commit Start response recovers the same meeting and host invitation", async (t) => {
  const f = await fixture(t),
    s = await f.create();
  const operation = { expectedRevision: 1, requestId: randomUUID() };
  const original = f.store.withSchedule.bind(f.store);
  let loseResponse = true;
  t.mock.method(f.store, "withSchedule", async (id, change) => {
    const result = await original(id, change);
    if (loseResponse) {
      loseResponse = false;
      throw new Error("response lost after commit");
    }
    return result;
  });
  const first = await f.request(
    "POST",
    `/api/schedules/${s.id}/start`,
    operation,
    s.cookie,
  );
  assert.equal(first.statusCode, 503);
  const saved = (await f.store.getSchedule(s.id))!;
  assert.equal(saved.status, "started");
  const before = await f.store.get(saved.meetingCode!);
  const retry = await f.request(
    "POST",
    `/api/schedules/${s.id}/start`,
    operation,
    s.cookie,
  );
  assert.equal(retry.statusCode, 200, retry.body);
  const body = retry.json(),
    host = new URL(body.hostUrl);
  assert.equal(host.pathname, `/host/${saved.meetingCode}`);
  assert.equal(
    body.schedule.liveGuestUrl,
    `${origin}/join/${saved.meetingCode}`,
  );
  assert.equal(f.store.data.size, 1);
  assert.deepEqual(await f.store.getSchedule(s.id), saved);
  assert.deepEqual(await f.store.get(saved.meetingCode!), before);
  assert.equal(
    (await f.enter(saved.meetingCode!, host.hash.slice(1))).statusCode,
    200,
  );
});

test("operator recovery requires a configured key and rotates capability, session and outstanding handoff", async (t) => {
  const f = await fixture(t),
    s = await f.create(),
    started = await f.start(s);
  const denied = await f.request(
    "POST",
    `/api/admin/schedules/${s.id}/recover`,
    {},
  );
  assert.equal(denied.statusCode, 401);
  const recovered = await f.request(
    "POST",
    `/api/admin/schedules/${s.id}/recover`,
    {},
    "",
    { authorization: `Bearer ${creationKey}` },
  );
  assert.equal(recovered.statusCode, 200, recovered.body);
  assert.equal(
    (
      await f.request(
        "GET",
        `/api/schedules/${s.id}/organizer`,
        undefined,
        s.cookie,
      )
    ).statusCode,
    401,
  );
  assert.equal(
    (
      await f.request("POST", `/api/schedules/${s.id}/organizer-session`, {
        capability: s.capability,
      })
    ).statusCode,
    401,
  );
  assert.equal((await f.enter(started.code, started.token)).statusCode, 403);
  const capability = new URL(recovered.json().organizerUrl).hash.slice(1);
  assert.equal(
    (
      await f.request("POST", `/api/schedules/${s.id}/organizer-session`, {
        capability,
      })
    ).statusCode,
    200,
  );
});

test("open creation does not grant operator recovery; hosted edition does not expose standalone schedules", async (t) => {
  await t.test("open creation", async (t) => {
    const f = await fixture(t, { CREATION_KEY: "" }),
      s = await f.create();
    assert.equal(
      (
        await f.request(
          "POST",
          `/api/admin/schedules/${s.id}/recover`,
          {},
          s.cookie,
        )
      ).statusCode,
      503,
    );
  });
  await t.test("hosted", async (t) => {
    const f = await fixture(t, { EDITION: "hosted" });
    assert.equal(
      (
        await f.request(
          "POST",
          "/api/schedules",
          { ...fields, creationKey },
          "",
          { origin },
        )
      ).statusCode,
      404,
    );
  });
});

test("explicit host reentry fences the old session and waits for physical removal before issuing a new cookie", async (t) => {
  const f = await fixture(t),
    s = await f.create(),
    started = await f.start(s);
  const initial = await f.enter(started.code, started.token);
  assert.equal(initial.statusCode, 200, initial.body);
  const oldCookie = cookies(initial),
    prior = await f.store.get(started.code);
  const entry = await f.request(
    "POST",
    `/api/schedules/${s.id}/host-entry`,
    { expectedRevision: 2, requestId: randomUUID() },
    s.cookie,
  );
  assert.equal(entry.statusCode, 200, entry.body);
  const token = new URL(entry.json().hostUrl).hash.slice(1);
  f.media.failRemove = true;
  const failed = await f.enter(started.code, token);
  assert.equal(failed.statusCode, 503, failed.body);
  assert.ok(!failed.cookies.some((c) => c.name === `mp_${started.code}`));
  const fenced = await f.store.get(started.code);
  assert.equal(fenced!.hostReentry!.phase, "fenced");
  assert.ok(
    fenced!.participants[0]!.mediaVersion >
      prior!.participants[0]!.mediaVersion,
  );
  assert.equal(
    (
      await f.request(
        "GET",
        `/api/meetings/${started.code}/state`,
        undefined,
        oldCookie,
      )
    ).statusCode,
    401,
  );
  f.media.failRemove = false;
  let release!: () => void, observed!: () => void;
  const waiting = new Promise<void>((resolve) => {
    observed = resolve;
  });
  f.media.holdRemove = () => {
    observed();
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  let settled = false;
  const held = f.enter(started.code, token).then((r) => {
    settled = true;
    return r;
  });
  await waiting;
  assert.equal(settled, false);
  assert.equal((await f.store.get(started.code))!.hostReentry!.phase, "fenced");
  release();
  const replacement = await held;
  assert.equal(replacement.statusCode, 200, replacement.body);
  assert.equal((await f.enter(started.code, token)).statusCode, 403);
  assert.equal(
    (
      await f.request(
        "GET",
        `/api/meetings/${started.code}/state`,
        undefined,
        cookies(replacement),
      )
    ).statusCode,
    200,
  );
});

test("competing handoff redemption admits only one host, and ended or missing rooms cannot be recreated", async (t) => {
  const f = await fixture(t),
    s = await f.create(),
    started = await f.start(s);
  assert.equal((await f.enter(started.code, started.token)).statusCode, 200);
  const response = await f.request(
    "POST",
    `/api/schedules/${s.id}/host-entry`,
    { expectedRevision: 2, requestId: randomUUID() },
    s.cookie,
  );
  const token = new URL(response.json().hostUrl).hash.slice(1);
  const redeemed = await Promise.all([
    f.enter(started.code, token),
    f.enter(started.code, token),
  ]);
  assert.equal(redeemed.filter((r) => r.statusCode === 200).length, 1);
  await f.store.change(started.code, (m) => {
    endMeeting(m, "host");
  });
  assert.equal(
    (await f.request("GET", `/api/schedules/${s.id}`)).json().schedule.status,
    "ended",
  );
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/schedules/${s.id}/host-entry`,
        { expectedRevision: 3, requestId: randomUUID() },
        s.cookie,
      )
    ).statusCode,
    409,
  );
  f.store.data.delete(started.code);
  assert.equal(
    (await f.request("GET", `/api/schedules/${s.id}`)).json().schedule.status,
    "unavailable",
  );
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/schedules/${s.id}/start`,
        { expectedRevision: 3, requestId: randomUUID() },
        s.cookie,
      )
    ).statusCode,
    409,
  );
  assert.equal(f.store.data.size, 0);
});

test("schedule transactions discard mutations and meeting changes on failure", async (t) => {
  const f = await fixture(t),
    s = await f.create(),
    before = await f.store.getSchedule(s.id);
  await assert.rejects(
    f.store.withSchedule(s.id, (schedule) => {
      schedule.status = "started";
      schedule.meetingCode = "orphan";
      throw new Error("creation failed");
    }),
    /creation failed/,
  );
  assert.deepEqual(await f.store.getSchedule(s.id), before);
  assert.equal(f.store.data.size, 0);
  const started = await f.start(s),
    room = await f.store.get(started.code);
  await assert.rejects(
    f.store.withSchedule(s.id, (schedule, meeting) => {
      schedule.title = "lost";
      meeting!.ended = true;
      throw new Error("transaction failed");
    }),
    /transaction failed/,
  );
  assert.deepEqual(await f.store.get(started.code), room);
  assert.equal((await f.store.getSchedule(s.id))!.title, fields.title);
});

test("queued edits recheck their time window after acquiring schedule ownership", async (t) => {
  const f = await fixture(t),
    s = await f.create();
  let release!: () => void, locked!: () => void;
  const entered = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const blocker = f.store.withSchedule(s.id, async () => {
    locked();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { value: undefined };
  });
  await entered;
  const update = f.request(
    "PATCH",
    `/api/schedules/${s.id}`,
    {
      ...fields,
      password: undefined,
      title: "Expired edit",
      endsAt: new Date(now + 1000).toISOString(),
      expectedRevision: 1,
    },
    s.cookie,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.setTime(now + 1001);
  release();
  await blocker;
  assert.equal((await update).statusCode, 400);
  assert.equal((await f.store.getSchedule(s.id))!.title, fields.title);
});

test("the existing cleanup pass removes schedules after end plus 30 days and retains live meetings", async (t) => {
  const f = await fixture(t),
    pending = await f.create(),
    canceled = await f.create(),
    live = await f.create(),
    unused = await f.create(),
    recent = await f.create();
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/schedules/${canceled.id}/cancel`,
        { expectedRevision: 1 },
        canceled.cookie,
      )
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/schedules/${recent.id}/cancel`,
        { expectedRevision: 1 },
        recent.cookie,
      )
    ).statusCode,
    200,
  );
  const started = await f.start(live);
  const abandoned = await f.start(unused);
  assert.equal((await f.enter(started.code, started.token)).statusCode, 200);
  for (const s of [pending, canceled, live, unused])
    await f.store.withSchedule(s.id, (state) => {
      state.endsAt = now - 30 * 86400000 - 1;
      state.organizerExpiresAt = now - 1;
      return { value: undefined };
    });
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/admin/schedules/${pending.id}/recover`,
        {},
        "",
        { authorization: `Bearer ${creationKey}` },
      )
    ).statusCode,
    410,
  );
  t.mock.timers.tick(5000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(await f.store.getSchedule(pending.id), null);
  assert.equal(await f.store.getSchedule(canceled.id), null);
  assert.equal(await f.store.getSchedule(unused.id), null);
  assert.equal((await f.store.get(abandoned.code))!.ended, true);
  assert.ok(await f.store.getSchedule(live.id));
  assert.ok(await f.store.getSchedule(recent.id));
  assert.ok(await f.store.get(started.code));
  assert.equal(
    (await f.request("GET", `/api/schedules/${pending.id}`)).statusCode,
    404,
  );
  assert.equal(
    (
      await f.request(
        "POST",
        `/api/schedules/${pending.id}/start`,
        { expectedRevision: 1, requestId: randomUUID() },
        pending.cookie,
      )
    ).statusCode,
    404,
  );
  await f.store.change(started.code, (m) => {
    endMeeting(m, "host");
  });
  t.mock.timers.tick(60000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(await f.store.getSchedule(live.id), null);
  assert.ok(await f.store.get(started.code));
});

test("retained live schedules cannot monopolize later cleanup batches", async (t) => {
  const f = await fixture(t),
    s = await f.create(),
    started = await f.start(s);
  assert.equal((await f.enter(started.code, started.token)).statusCode, 200);
  const schedule = (await f.store.getSchedule(s.id))!,
    meeting = (await f.store.get(started.code))!;
  const cutoff = now - 30 * 86400000;
  for (let i = 0; i < 101; i++) {
    const id = String(i).padStart(43, "0"),
      code = `retained-${i}`;
    f.store.schedules.set(id, {
      ...structuredClone(schedule),
      id,
      endsAt: cutoff - 1,
      meetingCode: code,
    });
    f.store.data.set(code, {
      ...structuredClone(meeting),
      code,
      scheduleId: id,
    });
  }
  const later = "z".repeat(43);
  f.store.schedules.set(later, {
    ...structuredClone(schedule),
    id: later,
    status: "canceled",
    endsAt: cutoff - 1,
    meetingCode: undefined,
  });
  const first = await f.store.expireSchedules(cutoff);
  assert.equal(first.removed, 0);
  assert.ok(first.nextAfter);
  const second = await f.store.expireSchedules(cutoff, first.nextAfter!);
  assert.equal(second.removed, 1);
  assert.equal(second.nextAfter, null);
  assert.equal(await f.store.getSchedule(later), null);
  assert.ok(await f.store.getSchedule("0".repeat(43)));
});
