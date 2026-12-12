import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type pg from "pg";
import { GatewayPresence } from "../src/gateway-presence.js";
import { maintenanceLimit, MemoryStore, PgStore, type Meeting, type MaintenanceWork } from "../src/store.js";

// An explicitly selected disposable, socket-only cluster is required. This test
// never reads DATABASE_URL or connects to an application's database.
const socket = process.env.COVEMEET_RELIABILITY_PG_SOCKET;
const port = Number(process.env.COVEMEET_RELIABILITY_PG_PORT ?? "55447");
const databaseUrl = process.env.PHONE_TEST_DATABASE_URL;
const enabled = Boolean(socket || databaseUrl);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

async function fixture(t: TestContext) {
  let url: string;
  if (socket) {
    assert.ok(path.isAbsolute(socket));
    assert.match(path.basename(socket), /^covemeet-reliability-[A-Za-z0-9]+$/);
    assert.ok(Number.isInteger(port) && port > 1024 && port < 65536);
    url = `postgres://covemeet_reliability@${encodeURIComponent(socket)}:${port}/covemeet_reliability_test`;
  } else {
    const parsed = new URL(databaseUrl!);
    assert.ok(["127.0.0.1", "localhost", "phone-postgres"].includes(parsed.hostname));
    assert.equal(parsed.pathname, "/covemeet_phone_test", "Disposable database required");
    url = databaseUrl!;
  }
  const stores: PgStore[] = [];
  const code = `reliability-${randomUUID()}`;
  async function open(options = "") {
    const store = new PgStore(url);
    store.pool.options.max = 1;
    store.pool.options.options = options;
    stores.push(store);
    return store;
  }
  const store = await open();
  t.after(async () => {
    try {
      await store.pool.query("DELETE FROM schedules WHERE id=$1", [code]);
      await store.pool.query("DELETE FROM meetings WHERE code=$1", [code]);
    } finally {
      await Promise.all(stores.map((item) => item.close()));
    }
  });
  await store.init();
  const meeting: Meeting = {
    id: code,
    code,
    room: `${code}-room`,
    title: "Reliability fixture",
    mode: "meeting",
    locked: false,
    ended: false,
    recordingAllowed: false,
    createdAt: Date.now(),
    revision: 1,
    passwordHash: "unused-local-fixture",
    hostTokenExpiresAt: 0,
    bans: { ip: [], device: [] },
    breakouts: [],
    messages: [],
    recordings: [],
    participants: [{
      id: "guest",
      name: "Guest",
      role: "participant",
      status: "admitted",
      audioAllowed: true,
      videoAllowed: true,
      mediaVersion: 1,
      tokenHash: "fixture-session",
      expiresAt: Date.now() + 60_000,
      ipHash: "fixture-ip",
      deviceHash: "fixture-device",
      breakoutId: null,
    }],
  };
  await store.create(meeting);
  return { store, open, code, meeting, url };
}

test("maintenance scans page past completed history and find late work in ended rooms", { skip: !enabled }, async (t) => {
  const { store, meeting, code } = await fixture(t);
  const memory = new MemoryStore();
  const ids: string[] = [];
  const expected: Record<MaintenanceWork, string[]> = { control: [], files: [], delivery: [] };
  const add = async (extra: Partial<Meeting>, ...work: MaintenanceWork[]) => {
    const id = code + "-" + String(ids.length).padStart(3, "0");
    const m = {
      ...meeting, id, code: id, room: id, ended: true, cleanupPending: false,
      participants: [], ...extra,
    };
    await store.create(m);
    ids.push(id);
    await memory.create(structuredClone(m));
    for (const kind of work) expected[kind].push(id);
  };
  const recording = { id: "recovery", createdAt: 1, status: "ready" };
  const guest = meeting.participants[0]!;
  try {
    for (let i = 0; i < 18; i++) {
      await add({ ended: false }, "control");
      await add({ recordings: [{ ...recording, status: "deleted" }] });
      await add({ recordings: [{ ...recording, autoLinkPending: true }] }, "files", "delivery");
    }
    await add({ cleanupPending: true }, "control");
    await add({ participants: [guest] }, "control");
    await add({ participants: [{ ...guest, status: "left", auditReferenced: false }] }, "control");
    await add({ participants: [{ ...guest, status: "kicked", enforcementPending: true }] }, "control");
    await add({ recordings: [{ ...recording, status: "stopping" }] }, "control");
    await add({ recordings: [{ ...recording, status: "encrypting" }] }, "files");
    await add({ recordings: [{ ...recording, status: "failed", rawCleanupPending: true }] }, "files");
    await add({ recordings: [{ ...recording, expiresAt: 1 }] }, "files", "delivery");
    await add({ recordings: [recording] }, "files");
    await add({ retentionPurgedAt: 1 });
    for (const work of ["control", "files", "delivery"] as const) {
      for (const source of [store, memory]) {
        const seen: string[] = [];
        let cursor = code;
        const through = await source.maintenanceThrough(work);
        assert.ok(through);
        for (;;) {
          const page = await source.maintenancePage(work, cursor, through);
          assert.ok(page.length <= maintenanceLimit[work]);
          const matches = page.filter((row) => row.code.startsWith(code + "-"));
          seen.push(...matches.map((row) => row.code));
          if (matches.length < maintenanceLimit[work]) break;
          const next = matches.at(-1)!.code;
          assert.ok(next > cursor && seen.length <= ids.length, "maintenance cursor must advance");
          cursor = next;
        }
        assert.deepEqual(seen, expected[work], work);
      }
    }
    const previous = await store.maintenanceThrough("delivery");
    assert.ok(previous);
    await add({ recordings: [{ ...recording, autoLinkPending: true }] }, "files", "delivery");
    for (const source of [store, memory]) {
      assert.deepEqual(await source.maintenancePage("delivery", previous, previous), []);
      const next = await source.maintenanceThrough("delivery");
      assert.equal(next, ids.at(-1));
      assert.equal((await source.maintenancePage("delivery", previous, next!))[0]?.code, ids.at(-1));
    }
    await store.change(ids[1]!, (m) => { m.recordings = [{ ...recording, autoLinkPending: true }]; });
    assert.equal((await store.maintenancePage("delivery", code, previous))[0]?.code, ids[1]);
    await store.change(ids[1]!, (m) => { m.recordings = []; });
    assert.equal((await store.maintenancePage("delivery", code, previous))[0]?.code, ids[2]);
  } finally {
    await store.pool.query("DELETE FROM meetings WHERE code = ANY($1::text[])", [ids]);
    await memory.close();
  }
});

test("PostgreSQL preserves every concurrent meeting mutation across independent stores", { skip: !enabled }, async (t) => {
  const { store, open, code } = await fixture(t);
  const peer = await open();
  const count = 24;
  await Promise.all(Array.from({ length: count }, (_, index) =>
    (index % 2 ? peer : store).change(code, async (meeting) => {
      // Yield while holding the row lock so multiple connections overlap.
      await new Promise<void>((resolve) => setImmediate(resolve));
      meeting.bans.device.push(`blocked-device-${index}`);
      meeting.locked = true;
    }),
  ));
  const saved = await peer.get(code);
  assert.equal(saved.revision, count + 1);
  assert.equal(saved.locked, true);
  assert.deepEqual(new Set(saved.bans.device), new Set(
    Array.from({ length: count }, (_, index) => `blocked-device-${index}`),
  ));
  assert.equal(saved.bans.device.length, count);
});

test("PostgreSQL rolls back a rejected callback before a competing writer proceeds", { skip: !enabled }, async (t) => {
  const { store, open, code, meeting } = await fixture(t);
  const peer = await open();
  const entered = deferred(), release = deferred();
  const expected = new Error("Local callback rejected");
  const rejected = store.change(code, async (current) => {
    current.locked = true;
    current.bans.device.push("must-roll-back");
    current.participants[0]!.status = "banned";
    entered.resolve();
    await release.promise;
    throw expected;
  });
  const rejection = assert.rejects(rejected, (error) => error === expected);
  await entered.promise;
  const competing = peer.change(code, (current) => {
    assert.deepEqual(current, meeting);
    current.title = "Committed after rollback";
  });
  release.resolve();
  await Promise.all([rejection, competing]);
  assert.deepEqual(await store.get(code), {
    ...meeting,
    title: "Committed after rollback",
    revision: 2,
  });
});

test("PostgreSQL lock timeout rejects cleanly and the same pool can retry", { skip: !enabled }, async (t) => {
  const { store, open, code } = await fixture(t);
  const impatient = await open("-c lock_timeout=50ms");
  const entered = deferred(), release = deferred();
  const holding = store.change(code, async (meeting) => {
    entered.resolve();
    await release.promise;
    meeting.locked = true;
  });
  await entered.promise;
  try {
    await assert.rejects(impatient.change(code, () => {
      assert.fail("A callback must not run before acquiring the row lock");
    }), (error: unknown) => (error as { code?: string }).code === "55P03");
  } finally {
    release.resolve();
    await holding;
  }
  await impatient.change(code, (meeting) => {
    assert.equal(meeting.locked, true);
    meeting.participants[0]!.status = "banned";
  });
  const saved = await store.get(code);
  assert.equal(saved.revision, 3);
  assert.equal(saved.participants[0].status, "banned");
});

test("PostgreSQL serialization failure leaves no partial mutation and permits retry", { skip: !enabled }, async (t) => {
  const { store, code, meeting } = await fixture(t);
  await assert.rejects(store.change(code, (current) => {
    current.locked = true;
    current.bans.device.push("must-roll-back");
    // A malformed callback result must not leave an open transaction behind.
    Object.assign(current, { invalid: 1n });
  }), /BigInt/);
  assert.deepEqual(await store.get(code), meeting);
  await store.change(code, (current) => { current.locked = true; });
  assert.deepEqual(await store.get(code), { ...meeting, locked: true, revision: 2 });
});

test("PostgreSQL state polling and a replacement store retain committed bans and session replacement", { skip: !enabled }, async (t) => {
  const { store, open, code } = await fixture(t);
  const first = await store.getState(code, "fixture-session");
  assert.equal(first?.candidates[0]?.status, "admitted");
  const writer = await open();
  // A direct moderation write deliberately does not increment Meeting.revision.
  await writer.pool.query(
    `UPDATE meetings SET data=jsonb_set(jsonb_set(jsonb_set(jsonb_set(data,
      '{locked}', 'true'), '{participants,0,status}', '"banned"'),
      '{bans,device}', '["fixture-device"]'),
      '{participants,0,tokenHash}', '"replacement-session"') WHERE code=$1`,
    [code],
  );
  for (const reader of [store, await open()]) {
    const stale = await reader.getState(code, "fixture-session");
    assert.deepEqual(stale?.candidates, []);
    const current = await reader.getState(code, "replacement-session");
    assert.equal(current?.meeting.locked, true);
    assert.equal(current?.meeting.revision, 1);
    assert.equal(current?.candidates[0]?.status, "banned");
    assert.deepEqual(current?.meeting.bans.device, ["fixture-device"]);
  }
  assert.equal(first?.candidates[0]?.status, "admitted");
  assert.equal(first?.meeting.locked, false);
});

test("PostgreSQL reusing a row after deletion does not revive its cached participant", { skip: !enabled }, async (t) => {
  const { store, code, meeting } = await fixture(t);
  await store.getState(code, "fixture-session");
  await store.pool.query("DELETE FROM meetings WHERE code=$1", [code]);
  assert.equal(await store.getState(code, "fixture-session"), null);
  const replacement = structuredClone(meeting);
  replacement.participants[0]!.tokenHash = "new-session";
  replacement.participants[0]!.status = "waiting";
  await store.create(replacement);
  assert.deepEqual((await store.getState(code, "fixture-session"))?.candidates, []);
  assert.equal((await store.getState(code, "new-session"))?.candidates[0]?.status, "waiting");
});

test("PostgreSQL disconnects reject the operation without crashing and a healthy request recovers", { skip: !enabled }, async (t) => {
  for (const operation of ["meeting", "schedule", "recording"]) {
    await t.test(operation, async (t) => {
      const { store, code, url } = await fixture(t);
      const now = Date.now();
      await store.createSchedule({
        id: code, title: "Schedule fixture", hostName: "Host", mode: "meeting",
        passwordHash: "unused", startsAt: now, endsAt: now + 60_000,
        timeZone: "UTC", status: "started", revision: 1, createdAt: now,
        organizerHash: "unused", organizerGeneration: 1,
        organizerExpiresAt: now + 60_000, calendarUid: code,
        calendarSequence: 0, calendarStamp: now, meetingCode: code,
      });
      // Isolate an unhandled driver error so a regression fails this assertion
      // instead of terminating the entire test runner.
      const script = `
        import assert from 'node:assert/strict';
        import pg from 'pg';
        import { PgStore } from ${JSON.stringify(new URL("../src/store.js", import.meta.url).href)};
        const store = new PgStore(process.env.RELIABILITY_CHILD_DATABASE_URL);
        store.pool.options.max = 1;
        const control = new pg.Pool({connectionString: process.env.RELIABILITY_CHILD_DATABASE_URL, max: 1});
        const code = ${JSON.stringify(code)}, operation = ${JSON.stringify(operation)};
        let connection;
        store.pool.on('connect', (client) => { connection = client; });
        try {
          const before = await store.get(code);
          const beforeSchedule = await store.getSchedule(code);
          const killed = connection.processID;
          const disconnect = async () => {
            const result = await control.query('SELECT pg_terminate_backend($1) AS terminated', [killed]);
            assert.equal(result.rows[0].terminated, true);
            await new Promise((resolve) => setTimeout(resolve, 30));
          };
          await assert.rejects(async () => {
            if (operation === 'meeting') return store.change(code, async (meeting) => {
              meeting.locked = true;
              meeting.bans.device.push('uncommitted-ban');
              await disconnect();
              return 'must not acknowledge';
            });
            if (operation === 'schedule') return store.withSchedule(code, async (schedule, meeting) => {
              schedule.title = 'uncommitted schedule';
              meeting.locked = true;
              await disconnect();
              return {value: 'must not acknowledge'};
            });
            return store.withRecordingLock(code, 'local-recording', async () => {
              await disconnect();
              return 'must not acknowledge';
            });
          }, /connection|ownership/i);
          assert.deepEqual(await store.get(code), before);
          assert.deepEqual(await store.getSchedule(code), beforeSchedule);
          assert.notEqual(connection.processID, killed, 'Dead connection was reused');
          await store.change(code, (meeting) => { meeting.locked = true; });
          assert.equal((await store.get(code)).locked, true);
          if (operation === 'recording') {
            const recovered = await store.withRecordingLock(code, 'local-recording', async () => 'recovered');
            assert.deepEqual(recovered, {acquired: true, value: 'recovered'});
          }
          console.log('operation rejected; state rolled back; pool recovered');
        } finally {
          await Promise.all([store.close(), control.end()]);
        }
      `;
      const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
        encoding: "utf8", timeout: 10_000,
        env: { ...process.env, RELIABILITY_CHILD_DATABASE_URL: url },
      });
      assert.equal(child.error, undefined, child.error?.message);
      assert.equal(child.signal, null, child.stderr);
      assert.equal(child.status, 0, child.stderr);
      assert.match(child.stdout, /state rolled back; pool recovered/);
    });
  }
});

test("PostgreSQL repeated transaction checkout removes its connection error listener", { skip: !enabled }, async (t) => {
  const { store, code } = await fixture(t);
  let client: pg.PoolClient | undefined;
  store.pool.on("acquire", (current) => { client = current; });
  await store.change(code, () => {});
  assert.ok(client);
  const idleListeners = client.listenerCount("error");
  for (let index = 0; index < 20; index++) {
    await store.change(code, () => {});
    assert.equal(client.listenerCount("error"), idleListeners);
  }
  assert.equal(idleListeners, 1, "Only the pool's idle-connection handler should remain");
});

test("a locked gateway batch honors a concurrent disconnect without losing other leases", { skip: !enabled, timeout: 10000 }, async (t) => {
  const { store, open, code } = await fixture(t);
  const peer = await open();
  const until = Date.now() + 6000;
  await store.change(code, (m) => {
    m.participants = Array.from({ length: 100 }, (_, index) => ({
      ...m.participants[0],
      id: String(index),
      gatewayConnectionId: "socket-" + index,
      gatewayPresenceUntil: until,
    }));
  });
  const original = (await store.getState(code, "fixture-session"))!.meeting;
  const gateway = new GatewayPresence(peer);
  t.after(() => gateway.close());
  const locked = deferred();
  const release = deferred();
  const update = store.change(code, async (m) => {
    locked.resolve();
    await release.promise;
    m.participants[0].gatewayConnectionId = "replacement";
    m.participants[1].status = "kicked";
    m.participants[2].expiresAt = Date.now();
  });
  await locked.promise;
  const pending = Promise.all(original.participants.map((p, index) =>
    gateway.renew(code, p, p.gatewayConnectionId!, index === 99 ? Date.now() : until, () => true)
  ));
  release.resolve();
  await update;
  const deadlines = await pending;
  const saved = (await store.getState(code, "fixture-session"))!.meeting;
  assert.equal(saved.revision, original.revision + 2);
  assert.equal(saved.participants[0].gatewayConnectionId, "replacement");
  assert.deepEqual(deadlines.slice(0, 3), [null, null, null]);
  for (const p of saved.participants.slice(0, 3))
    assert.equal(p.gatewayPresenceUntil, until);
  for (const p of saved.participants.slice(3)) {
    assert.ok(p.gatewayPresenceUntil! > until);
    assert.equal(p.gatewayPresenceUntil, deadlines[Number(p.id)]);
  }
});
