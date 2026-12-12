import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/server.js";
import { PgStore } from "../src/store.js";
import type { Media } from "../src/media.js";

const databaseUrl = process.env.PHONE_TEST_DATABASE_URL;

async function fixture(t: TestContext) {
  const url = new URL(databaseUrl!);
  assert.ok(
    ["127.0.0.1", "localhost", "phone-postgres"].includes(url.hostname),
  );
  assert.equal(
    url.pathname,
    "/covemeet_phone_test",
    "Disposable database required",
  );
  t.mock.timers.enable({ apis: ["setInterval"] });
  const origin = "http://localhost:5173",
    creationKey = "scheduling-postgres-creation-key-over-32-characters";
  const config = loadConfig({
    NODE_ENV: "test",
    EDITION: "self-hosted",
    SITE_ORIGIN: origin,
    SESSION_SECRET: "scheduling-postgres-session-secret-over-32-characters",
    CREATION_KEY: creationKey,
    DATABASE_URL: databaseUrl,
    RECORDING_ENABLED: "false",
  });
  const stores = [new PgStore(databaseUrl!), new PgStore(databaseUrl!)];
  for (const store of stores) await store.init();
  const media: Media = {
    available: false,
    async token() {
      throw new Error("No media fixture");
    },
    async remove() {},
    async sendReaction() {},
    async end() {},
    close() {},
  };
  const apps = await Promise.all(
    stores.map((store) => createApp(config, store, media)),
  );
  const owned: string[] = [];
  t.after(async () => {
    await Promise.all(apps.map((app) => app.close()));
    const cleanup = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    try {
      await cleanup.query(
        "DELETE FROM audit_events WHERE meeting_code IN (SELECT code FROM meetings WHERE data->>'scheduleId'=ANY($1::text[]))",
        [owned],
      );
      await cleanup.query("DELETE FROM schedules WHERE id=ANY($1::text[])", [
        owned,
      ]);
      await cleanup.query(
        "DELETE FROM meetings WHERE data->>'scheduleId'=ANY($1::text[])",
        [owned],
      );
    } finally {
      await cleanup.end();
    }
  });
  const request = (
    index: number,
    path: string,
    payload: object,
    cookie = "",
    method: "POST" | "PATCH" = "POST",
  ) =>
    apps[index]!.inject({
      method,
      url: path,
      headers: { origin, "x-requested-with": "MeetingPlatform", cookie },
      payload,
    });
  async function create() {
    const now = Date.now();
    const response = await request(0, "/api/schedules", {
      title: "PostgreSQL schedule",
      hostName: "Host",
      password: "test-password",
      mode: "meeting",
      startsAt: new Date(now - 1000).toISOString(),
      endsAt: new Date(now + 600000).toISOString(),
      timeZone: "UTC",
      creationKey,
    });
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json(),
      id = body.schedule.id;
    owned.push(id);
    const session = await request(0, `/api/schedules/${id}/organizer-session`, {
      capability: new URL(body.organizerUrl).hash.slice(1),
    });
    assert.equal(session.statusCode, 200, session.body);
    return {
      id,
      cookie: session.cookies.map((c) => `${c.name}=${c.value}`).join("; "),
    };
  }
  return { stores, request, create, owned };
}

test(
  "PostgreSQL serializes scheduled Start across applications and rolls back a failed meeting insertion",
  { skip: !databaseUrl },
  async (t) => {
    const { stores, request, create } = await fixture(t);
    const first = await create(),
      operation = { expectedRevision: 1, requestId: randomUUID() };
    const starts = await Promise.all(
      [0, 1].map((i) =>
        request(i, `/api/schedules/${first.id}/start`, operation, first.cookie),
      ),
    );
    for (const response of starts)
      assert.equal(response.statusCode, 200, response.body);
    assert.equal(starts[0]!.json().hostUrl, starts[1]!.json().hostUrl);
    const binding = await stores[1]!.getSchedule(first.id),
      original = await stores[1]!.get(binding!.meetingCode!);
    assert.ok(original);
    const count = await stores[0]!.pool.query(
      "SELECT count(*)::int AS count FROM meetings WHERE data->>'scheduleId'=$1",
      [first.id],
    );
    assert.equal(count.rows[0].count, 1);

    const failed = await create(),
      before = await stores[0]!.getSchedule(failed.id);
    await assert.rejects(
      stores[0]!.withSchedule(failed.id, (schedule) => {
        const duplicate = {
          ...structuredClone(original),
          scheduleId: failed.id,
        };
        schedule.status = "started";
        schedule.meetingCode = duplicate.code;
        return { value: undefined, createMeeting: duplicate };
      }),
      /duplicate key/,
    );
    assert.deepEqual(await stores[1]!.getSchedule(failed.id), before);
    assert.deepEqual(await stores[1]!.get(original.code), original);
    const retry = await request(
      1,
      `/api/schedules/${failed.id}/start`,
      { expectedRevision: 1, requestId: randomUUID() },
      failed.cookie,
    );
    assert.equal(retry.statusCode, 200, retry.body);
    assert.notEqual(
      (await stores[0]!.getSchedule(failed.id))!.meetingCode,
      original.code,
    );

    const competing = await create();
    const raced = await Promise.all([
      request(
        0,
        `/api/schedules/${competing.id}/start`,
        { expectedRevision: 1, requestId: randomUUID() },
        competing.cookie,
      ),
      request(
        1,
        `/api/schedules/${competing.id}/cancel`,
        { expectedRevision: 1 },
        competing.cookie,
      ),
    ]);
    assert.deepEqual(raced.map((r) => r.statusCode).sort(), [200, 409]);
    const final = await stores[1]!.getSchedule(competing.id);
    const rows = await stores[0]!.pool.query(
      "SELECT count(*)::int AS count FROM meetings WHERE data->>'scheduleId'=$1",
      [competing.id],
    );
    assert.equal(rows.rows[0].count, final!.status === "started" ? 1 : 0);

    const editable = await create(),
      now = Date.now();
    const editRace = await Promise.all([
      request(
        0,
        `/api/schedules/${editable.id}/start`,
        { expectedRevision: 1, requestId: randomUUID() },
        editable.cookie,
      ),
      request(
        1,
        `/api/schedules/${editable.id}`,
        {
          title: "Edited schedule",
          hostName: "Host",
          mode: "meeting",
          startsAt: new Date(now - 1000).toISOString(),
          endsAt: new Date(now + 600000).toISOString(),
          timeZone: "UTC",
          expectedRevision: 1,
        },
        editable.cookie,
        "PATCH",
      ),
    ]);
    assert.deepEqual(editRace.map((r) => r.statusCode).sort(), [200, 409]);
    const edited = (await stores[1]!.getSchedule(editable.id))!;
    assert.equal(edited.revision, 2);
    assert.equal(
      edited.status,
      editRace[0]!.statusCode === 200 ? "started" : "scheduled",
    );
    const created = await stores[0]!.pool.query(
      "SELECT data FROM meetings WHERE data->>'scheduleId'=$1",
      [editable.id],
    );
    assert.equal(created.rows.length, edited.status === "started" ? 1 : 0);
    if (edited.status === "started") {
      assert.equal(edited.title, "PostgreSQL schedule");
      assert.equal(created.rows[0].data.code, edited.meetingCode);
      assert.equal(created.rows[0].data.title, edited.title);
    } else assert.equal(edited.title, "Edited schedule");
  },
);

test(
  "PostgreSQL schedule cleanup advances past retained rooms and expires unused host invitations",
  { skip: !databaseUrl },
  async (t) => {
    const { stores, request, create, owned } = await fixture(t);
    const seed = await create();
    const response = await request(
      0,
      `/api/schedules/${seed.id}/start`,
      { expectedRevision: 1, requestId: randomUUID() },
      seed.cookie,
    );
    assert.equal(response.statusCode, 200, response.body);
    const host = new URL(response.json().hostUrl),
      code = host.pathname.split("/").at(-1)!;
    assert.equal(
      (
        await request(0, `/api/meetings/${code}/host`, {
          token: host.hash.slice(1),
        })
      ).statusCode,
      200,
    );
    const original = (await stores[0]!.get(code))!,
      schedule = (await stores[0]!.getSchedule(seed.id))!;
    assert.ok(original.lifecycle);
    const prefix = randomUUID().replaceAll("-", ""),
      cutoff = Date.now() - 30 * 86400000;
    for (let i = 0; i < 101; i++) {
      const id = prefix + String(i).padStart(11, "0"),
        code = randomUUID().replaceAll("-", "");
      owned.push(id);
      await stores[0]!.create({
        ...structuredClone(original),
        code,
        room: randomUUID(),
        scheduleId: id,
      });
      await stores[0]!.createSchedule({
        ...structuredClone(schedule),
        id,
        endsAt: cutoff - 1,
        meetingCode: code,
      });
    }
    const abandoned = prefix + "99999999999",
      abandonedCode = randomUUID().replaceAll("-", "");
    owned.push(abandoned);
    await stores[0]!.create({
      ...structuredClone(original),
      code: abandonedCode,
      room: randomUUID(),
      scheduleId: abandoned,
      lifecycle: undefined,
    });
    await stores[0]!.createSchedule({
      ...structuredClone(schedule),
      id: abandoned,
      endsAt: cutoff - 1,
      meetingCode: abandonedCode,
    });
    const first = await stores[0]!.expireSchedules(cutoff);
    assert.equal(first.removed, 0);
    assert.ok(first.nextAfter);
    const second = await stores[1]!.expireSchedules(cutoff, first.nextAfter!);
    assert.equal(second.removed, 1);
    assert.equal(second.nextAfter, null);
    assert.equal(await stores[0]!.getSchedule(abandoned), null);
    assert.equal((await stores[0]!.get(abandonedCode))!.ended, true);
    assert.ok(await stores[1]!.getSchedule(prefix + "00000000000"));
  },
);
