import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { FastifyInstance } from "fastify";
import argon2 from "argon2";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/server.js";
import type { Media } from "../src/media.js";
import { MemoryStore, type Participant } from "../src/store.js";
import { occupiesMeetingSeat } from "../src/meeting-limits.js";
import { RecordingService } from "../src/recordings.js";

// Full application-state acceptance (real password work, four requests at a time):
// COVEMEET_CAPACITY_ACCEPTANCE=1 node --import tsx --test apps/api/test/capacity-admission.test.ts
// MemoryStore and the media adapter do not establish database or media capacity.
const origin = "http://localhost:5173";
const password = "capacity-fixture-passphrase";
const fullAcceptance = process.env.COVEMEET_CAPACITY_ACCEPTANCE === "1";

class Client {
  cookie = "";
  constructor(
    readonly app: FastifyInstance,
    readonly index: number,
  ) {}
  async request(method: "GET" | "POST", url: string, payload?: object) {
    const response = await this.app.inject({
      method,
      url,
      payload,
      remoteAddress: `198.18.${Math.floor(this.index / 250)}.${(this.index % 250) + 1}`,
      headers: {
        origin,
        "x-requested-with": "MeetingPlatform",
        cookie: this.cookie,
      },
    });
    const values = response.headers["set-cookie"];
    const jar = new Map(
      this.cookie
        .split("; ")
        .filter(Boolean)
        .map((pair) => {
          const at = pair.indexOf("=");
          return [pair.slice(0, at), pair.slice(at + 1)];
        }),
    );
    for (const value of Array.isArray(values)
      ? values
      : values
        ? [String(values)]
        : []) {
      const pair = value.split(";", 1)[0]!;
      const at = pair.indexOf("=");
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    this.cookie = [...jar].map(([key, value]) => `${key}=${value}`).join("; ");
    return response;
  }
}

async function parallel<T, R>(
  items: T[],
  work: (item: T, index: number) => Promise<R>,
) {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      for (;;) {
        const index = next++;
        if (index >= items.length) break;
        results[index] = await work(items[index]!, index);
      }
    }),
  );
  return results;
}

async function fixture(
  t: TestContext,
  mode: "meeting" | "webinar",
  limit?: number,
) {
  const config = loadConfig({
    NODE_ENV: "test",
    EDITION: "self-hosted",
    SITE_ORIGIN: origin,
    SESSION_SECRET: "capacity-fixture-session-secret-at-least-32-characters",
    RECORDING_ENABLED: "false",
    ...(limit
      ? {
          MEETING_PARTICIPANT_LIMIT: String(limit),
          WEBINAR_PARTICIPANT_LIMIT: String(limit),
        }
      : {}),
  });
  const store = new MemoryStore();
  const issued = new Map<
    string,
    { role: string; audio: boolean; video: boolean }
  >();
  const media: Media = {
    available: true,
    token: async (_meeting, p) => {
      issued.set(p.id, {
        role: p.role,
        audio: p.audioAllowed,
        video: p.videoAllowed,
      });
      return `capacity-fixture-${p.id}`;
    },
    remove: async () => {},
    end: async () => {},
    sendReaction: async () => {},
    close() {},
  };
  const app = await createApp(config, store, media);
  t.after(() => app.close());
  const host = new Client(app, 0);
  const created = await host.request("POST", "/api/meetings", {
    title: "Capacity fixture",
    hostName: "Host",
    password,
    mode,
  });
  assert.equal(created.statusCode, 200, created.body);
  const { code, hostToken } = created.json();
  const exchanged = await host.request("POST", `/api/meetings/${code}/host`, {
    token: hostToken,
  });
  assert.equal(exchanged.statusCode, 200, exchanged.body);
  const base = `/api/meetings/${code}`;
  const clients = (count: number, offset = 1) =>
    Array.from(
      { length: count },
      (_, index) => new Client(app, offset + index),
    );
  const join = (client: Client) =>
    client.request("POST", `${base}/join`, {
      name: `Guest ${client.index}`,
      password,
    });
  const action = (id: string, action: string) =>
    host.request("POST", `${base}/participants/${id}/action`, { action });
  return { app, config, store, media, issued, host, code, base, clients, join, action };
}

for (const mode of ["meeting", "webinar"] as const)
  test(`${mode}: concurrent final-seat admission, duplicate retries and released-seat reuse`, async (t) => {
    const f = await fixture(t, mode, 8);
    const guests = f.clients(6);
    const initial = await parallel(guests, f.join);
    for (const response of initial)
      assert.equal(response.statusCode, 200, response.body);
    const contenders = f.clients(2, 100);
    const raced = await Promise.all(contenders.map(f.join));
    assert.deepEqual(raced.map((r) => r.statusCode).sort(), [200, 409]);
    const winner = contenders[raced.findIndex((r) => r.statusCode === 200)]!;
    const winnerId = raced
      .find((r) => r.statusCode === 200)!
      .json().participantId;
    const cookie = winner.cookie;
    for (const response of await Promise.all([
      f.join(winner),
      f.join(winner),
      f.join(winner),
    ])) {
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json().participantId, winnerId);
    }
    assert.equal(winner.cookie, cookie);
    assert.equal((await f.join(f.clients(1, 120)[0]!)).statusCode, 409);
    const admitted = await f.action(winnerId, "admit");
    assert.equal(admitted.statusCode, 200, admitted.body);
    const left = await winner.request("POST", `${f.base}/leave`, {});
    assert.equal(left.statusCode, 200, left.body);
    const replacements = await Promise.all(f.clients(2, 130).map(f.join));
    assert.deepEqual(replacements.map((r) => r.statusCode).sort(), [200, 409]);
    const state = (await f.store.get(f.code))!;
    assert.equal(state.participants.filter(occupiesMeetingSeat).length, 8);
    assert.equal(
      new Set(state.participants.map((p) => p.id)).size,
      state.participants.length,
    );
    assert.equal(
      state.participants.find((p) => p.id === winnerId)!.status,
      "left",
    );
  });

test("shared-NAT join budget caps fresh guests without consuming host moderation authority", async (t) => {
  const f = await fixture(t, "webinar");
  // Isolate the HTTP IP budget; real password work is covered by the opt-in run.
  t.mock.method(argon2, "verify", async () => true);
  let firstId = "";
  for (let i = 0; i < 120; i++) {
    const response = await f.join(new Client(f.app, 0));
    assert.equal(
      response.statusCode,
      200,
      `same-NAT guest ${i + 1}: ${response.body}`,
    );
    firstId ||= response.json().participantId;
  }
  const denied = await f.join(new Client(f.app, 0));
  assert.equal(denied.statusCode, 429);
  assert.equal((await f.join(new Client(f.app, 200))).statusCode, 200);
  const admitted = await f.action(firstId, "admit");
  assert.equal(admitted.statusCode, 200, admitted.body);
  assert.equal((await f.store.get(f.code))!.participants.length, 122);
});

test("recording files keep moving while a control pass is stuck", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await fixture(t, "meeting");
  await f.store.change(f.code, (m) => {
    m.recordings.push({ id: "unfinished", status: "encrypting", createdAt: 1 });
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const calls: string[] = [];
  t.mock.method(RecordingService.prototype, "reconcile", async (m, phase) => {
    assert.equal(m.code, f.code);
    calls.push(phase);
    if (phase === "capture") await gate;
  });
  try {
    for (let i = 1; i <= 2; i++) {
      t.mock.timers.tick(5000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(calls.filter((phase) => phase === "capture").length, 1);
      assert.equal(calls.filter((phase) => phase === "files").length, i);
    }
  } finally {
    release();
  }
});

test("host end and maintenance share a cleanup attempt and retry failed media removal", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await fixture(t, "meeting");
  const guest = f.clients(1)[0]!;
  const joined = await f.join(guest);
  assert.equal((await f.action(joined.json().participantId, "admit")).statusCode, 200);
  assert.equal((await guest.request("POST", f.base + "/media", {})).statusCode, 200);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  f.media.end = async () => {
    if (++attempts !== 1) return;
    started.resolve();
    await release.promise;
    throw new Error("Temporary room service outage");
  };
  const ending = f.host.request("POST", f.base + "/end", {});
  await started.promise;
  try {
    t.mock.timers.tick(5000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(attempts, 1);
    assert.equal((await guest.request("POST", f.base + "/media", {})).statusCode, 410);
    assert.equal((await f.join(f.clients(1, 10)[0]!)).statusCode, 410);
  } finally {
    release.resolve();
  }
  const pending = await ending;
  assert.equal(pending.statusCode, 202, pending.body);
  assert.equal(pending.json().cleanupPending, true);
  const read = async () => (await f.host.request("GET", f.base + "/state")).json().meeting;
  assert.equal((await read()).cleanupPending, true);
  t.mock.timers.tick(5000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
  const complete = await read();
  assert.equal(complete.ended, true);
  assert.equal(complete.locked, true);
  assert.equal(complete.cleanupPending, false);
  assert.ok((await f.store.get(f.code))!.participants.every((p) => !p.enforcementPending));
});

test("a delayed failure observes cleanup completed by another API process", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await fixture(t, "meeting");
  const other = await createApp(f.config, f.store, { ...f.media });
  t.after(() => other.close());
  const host = new Client(other, 0);
  host.cookie = f.host.cookie;
  const first = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  f.media.end = async () => {
    first.resolve();
    await finished.promise;
    throw new Error("Lost deletion response");
  };
  const inFlight = f.host.request("POST", f.base + "/end", {});
  await first.promise;
  try {
    const confirmed = await host.request("POST", f.base + "/end", {});
    assert.equal(confirmed.statusCode, 200, confirmed.body);
  } finally {
    finished.resolve();
  }
  const result = await inFlight;
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().cleanupPending, false);
});

test("ending a full self-hosted webinar does not reread the meeting per viewer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await fixture(t, "webinar");
  await f.store.change(f.code, (m) => {
    const host = m.participants[0]!;
    for (let i = 0; i < 1000; i++)
      m.participants.push({
        ...host,
        id: `viewer-${i}`,
        name: `Viewer ${i}`,
        role: "viewer",
        tokenHash: `viewer-session-${i}`,
        audioAllowed: false,
        videoAllowed: false,
      });
  });
  const read = t.mock.method(f.store, "get");
  const ended = await f.host.request("POST", `${f.base}/end`, {});
  assert.equal(ended.statusCode, 200, ended.body);
  assert.ok(read.mock.callCount() < 10, `Full room reads: ${read.mock.callCount()}`);
  const room = (await f.store.get(f.code))!;
  assert.equal(room.ended, true);
  assert.equal(room.cleanupPending, false);
  assert.equal(room.participants.length, 1001);
  assert.ok(room.participants.every((p) => !p.enforcementPending));
  await f.store.change(f.code, (m) => {
    for (const p of m.participants) p.expiresAt = Date.now() - 1;
  });
  read.mock.resetCalls();
  t.mock.timers.tick(5000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(read.mock.callCount() < 10, "Expiry repeated media teardown for every viewer");
  const expired = (await f.store.get(f.code))!;
  assert.equal(expired.participants.length, 1001);
  assert.ok(expired.participants.every((p) => p.status === "left" && !p.enforcementPending));
  assert.deepEqual(expired.participants.map((p) => p.mediaVersion), room.participants.map((p) => p.mediaVersion));
});

test("password backpressure remains bounded while host termination fences all in-flight joins", async (t) => {
  const f = await fixture(t, "meeting");
  let running = 0;
  let started!: () => void, release!: () => void;
  const sixStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const verify = t.mock.method(argon2, "verify", async () => {
    if (++running === 6) started();
    await gate;
    return true;
  });
  const pending = f.clients(6).map(f.join);
  await sixStarted;
  const overloaded = await f.join(f.clients(1, 50)[0]!);
  assert.equal(overloaded.statusCode, 429);
  assert.match(overloaded.json().error, /verification is busy/i);
  assert.equal(verify.mock.callCount(), 6);
  const ended = await f.host.request("POST", `${f.base}/end`, {});
  assert.equal(ended.statusCode, 200, ended.body);
  release();
  for (const response of await Promise.all(pending))
    assert.equal(response.statusCode, 410, response.body);
  assert.equal((await f.store.get(f.code))!.participants.length, 1);
  assert.equal((await f.join(f.clients(1, 60)[0]!)).statusCode, 410);
  assert.equal(f.issued.size, 0);
});

for (const [mode, guestCount] of [
  ["meeting", 99],
  ["webinar", 1000],
] as const)
  test(
    `${mode}: normal HTTP lifecycle reaches ${guestCount + 1} admitted people without capacity overflow`,
    {
      skip: fullAcceptance
        ? false
        : "Set COVEMEET_CAPACITY_ACCEPTANCE=1 for the bounded full-capacity exercise",
      timeout: 180000,
    },
    async (t) => {
      const f = await fixture(t, mode);
      const guests = f.clients(guestCount);
      let started = performance.now();
      const joined = await parallel(guests, f.join);
      for (const response of joined)
        assert.equal(response.statusCode, 200, response.body);
      const ids = joined.map(
        (response) => response.json().participantId as string,
      );
      assert.equal(new Set(ids).size, guestCount);
      t.diagnostic(
        `${guestCount} real-password HTTP joins: ${(performance.now() - started).toFixed(0)} ms; concurrency 4; distinct fixture IPs`,
      );
      started = performance.now();
      for (const response of await parallel(ids, (id) => f.action(id, "admit")))
        assert.equal(response.statusCode, 200, response.body);
      t.diagnostic(
        `${guestCount} host admissions: ${(performance.now() - started).toFixed(0)} ms; concurrency 4`,
      );
      const publicState = await f.host.request("GET", `${f.base}/state`);
      assert.equal(publicState.statusCode, 200, publicState.body);
      const snapshot = publicState.json().meeting;
      assert.equal(snapshot.attendeeCount, guestCount + 1);
      assert.equal(snapshot.participantLimit, mode === "meeting" ? 100 : 1010);
      if (mode === "webinar") {
        assert.equal(snapshot.webinar.viewers, 1000);
        assert.equal(snapshot.webinar.presenters, 1);
        const live = await f.host.request("POST", `${f.base}/webinar/start`, {
          expectedRevision: snapshot.webinar.revision,
          expectedControlRevision: snapshot.controlRevision,
        });
        assert.equal(live.statusCode, 200, live.body);
      }
      started = performance.now();
      for (const response of await parallel(guests, (client) =>
        client.request("POST", `${f.base}/media`, {}),
      ))
        assert.equal(response.statusCode, 200, response.body);
      assert.equal(f.issued.size, guestCount);
      for (const value of f.issued.values()) {
        assert.equal(value.role, mode === "meeting" ? "participant" : "viewer");
        assert.equal(value.audio, mode === "meeting");
        assert.equal(value.video, mode === "meeting");
      }
      t.diagnostic(
        `${guestCount} authorized media-adapter grants: ${(performance.now() - started).toFixed(0)} ms; no real SFU/media`,
      );
      for (const response of await Promise.all(f.clients(4, 1200).map(f.join)))
        assert.equal(response.statusCode, 409, response.body);
      for (const response of await parallel(guests.slice(0, 8), f.join))
        assert.equal(response.statusCode, 200, response.body);
      const state = (await f.store.get(f.code))!;
      assert.equal(state.participants.length, guestCount + 1);
      assert.equal(
        state.participants.filter((p: Participant) => p.status === "admitted")
          .length,
        guestCount + 1,
      );
    },
  );
