import assert from "node:assert/strict";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { LiveMedia, type Media } from "../src/media.js";
import { createReadiness, READINESS_TIMEOUT_MS } from "../src/readiness.js";
import { createApp } from "../src/server.js";
import { MemoryStore, PgStore } from "../src/store.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("readiness reports each dependency without propagating errors and recovers", async () => {
  let databaseFails = true;
  let mediaFails = false;
  const monitor = createReadiness(
    {
      database: async () => {
        if (databaseFails) throw new Error("postgres://user:secret@private/db");
      },
      meetingServer: async () => {
        if (mediaFails) throw new Error("private room and token");
      },
    },
    { cacheMs: 0 },
  );
  assert.deepEqual(await monitor.check(), {
    ok: false,
    checks: { database: "unavailable", meetingServer: "ok" },
  });
  await flush();
  databaseFails = false;
  mediaFails = true;
  assert.deepEqual(await monitor.check(), {
    ok: false,
    checks: { database: "ok", meetingServer: "unavailable" },
  });
  await flush();
  mediaFails = false;
  assert.deepEqual(await monitor.check(), {
    ok: true,
    checks: { database: "ok", meetingServer: "ok" },
  });
  monitor.close();
  assert.equal((await monitor.check()).ok, false);
});

test("deadline coalesces 1,000 callers and bounds work even when a probe ignores abort", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = deferred();
  let databaseCalls = 0,
    mediaCalls = 0;
  let signal: AbortSignal | undefined;
  const monitor = createReadiness(
    {
      database: async () => {
        databaseCalls++;
      },
      meetingServer: async (abort) => {
        mediaCalls++;
        signal = abort;
        await pending.promise;
      },
    },
    { cacheMs: 0 },
  );
  const first = monitor.check();
  const callers = Array.from({ length: 1000 }, () => monitor.check());
  assert.ok(callers.every((call) => call === first));
  await flush();
  t.mock.timers.tick(READINESS_TIMEOUT_MS);
  const result = await first;
  assert.deepEqual(result, {
    ok: false,
    checks: { database: "ok", meetingServer: "unavailable" },
  });
  assert.equal(signal?.aborted, true);
  for (let i = 0; i < 1000; i++) assert.equal(await monitor.check(), result);
  assert.equal(databaseCalls, 1);
  assert.equal(mediaCalls, 1);
  pending.resolve();
  await flush();
  assert.equal((await monitor.check()).ok, true);
  assert.equal(databaseCalls, 2);
  assert.equal(mediaCalls, 2);
  monitor.close();
});

test("completed probes are cached to prevent public probe amplification", async () => {
  let calls = 0;
  const monitor = createReadiness({
    database: async () => {
      calls++;
    },
    meetingServer: async () => {
      calls++;
    },
  });
  await monitor.check();
  await flush();
  for (let i = 0; i < 1000; i++) assert.equal((await monitor.check()).ok, true);
  assert.equal(calls, 2);
  monitor.close();
});

test("closing aborts pending probes, returns unavailable and never starts more work", async () => {
  const pending = deferred();
  let signal: AbortSignal | undefined;
  let calls = 0;
  const monitor = createReadiness({
    database: async (abort) => {
      calls++;
      signal = abort;
      await pending.promise;
    },
    meetingServer: async () => {},
  });
  const result = monitor.check();
  monitor.close();
  assert.equal((await result).ok, false);
  assert.equal(signal?.aborted, true);
  assert.equal((await monitor.check()).ok, false);
  assert.equal(calls, 1);
  pending.resolve();
  await flush();
});

for (const failed of [
  "none",
  "database",
  "meetingServer",
  "unconfigured",
] as const)
  test(`readiness HTTP status (${failed}) preserves independent liveness and omits secrets`, async (t) => {
    const config = loadConfig({
      NODE_ENV: "test",
      SESSION_SECRET: "readiness-fixture-secret-at-least-32-characters",
    });
    const store = new MemoryStore();
    if (failed === "database")
      store.ready = async () => {
        throw new Error("database-password");
      };
    const media: Media = {
      available: failed !== "unconfigured",
      ready: async () => {
        if (failed === "meetingServer") throw new Error("media-secret");
      },
      token: async () => "",
      remove: async () => {},
      sendReaction: async () => {},
      end: async () => {},
      close() {},
    };
    const app = await createApp(config, store, media);
    t.after(() => app.close());
    const live = await app.inject("/api/health");
    assert.equal(live.statusCode, 200);
    assert.deepEqual(live.json(), { ok: true });
    const ready = await app.inject("/api/ready");
    assert.equal(ready.statusCode, failed === "none" ? 200 : 503);
    assert.equal(ready.headers["cache-control"], "no-store");
    assert.deepEqual(ready.json(), {
      ok: failed === "none",
      checks: {
        database: failed === "database" ? "unavailable" : "ok",
        meetingServer:
          failed === "meetingServer" || failed === "unconfigured"
            ? "unavailable"
            : "ok",
      },
    });
  });

test("PostgreSQL probe releases normally, destroys an aborted query, and handles late acquisition", async (t) => {
  const store = new PgStore("postgres://fixture:fixture@127.0.0.1/readiness");
  t.after(() => store.close());
  let query = async (_sql: string) => {};
  let releases: boolean[] = [];
  const client = Object.assign(new EventEmitter(), {
    query: (sql: string) => {
      assert.equal(sql, "SELECT 1");
      return query(sql);
    },
    release: (destroy: boolean) => releases.push(destroy),
  });
  t.mock.method(store.pool, "connect", async () => client);
  await store.ready(new AbortController().signal);
  assert.deepEqual(releases, [false]);
  releases = [];
  const pending = deferred();
  query = () => pending.promise;
  const controller = new AbortController();
  const result = store.ready(controller.signal);
  await flush();
  controller.abort();
  assert.deepEqual(releases, [true]);
  pending.resolve();
  await assert.rejects(result, { name: "AbortError" });
  assert.deepEqual(releases, [true]);
  releases = [];
  const acquiring = deferred();
  t.mock.method(store.pool, "connect", async () => {
    await acquiring.promise;
    return client;
  });
  const lateAbort = new AbortController();
  const late = store.ready(lateAbort.signal);
  lateAbort.abort();
  acquiring.resolve();
  await assert.rejects(late, { name: "AbortError" });
  assert.deepEqual(releases, [true]);
  releases = [];
  query = async () => {
    client.emit("error", new Error("connection lost"));
  };
  await assert.rejects(
    store.ready(new AbortController().signal),
    /Database readiness failed/,
  );
  assert.deepEqual(releases, [true]);
  assert.equal(client.listenerCount("error"), 0);
});

test("concurrent public HTTP readiness calls share probes and avoid request-rate false alarms", async (t) => {
  const config = loadConfig({
    NODE_ENV: "test",
    SESSION_SECRET: "readiness-fixture-secret-at-least-32-characters",
  });
  const store = new MemoryStore();
  const pending = deferred();
  let databaseCalls = 0,
    mediaCalls = 0;
  store.ready = async () => {
    databaseCalls++;
    await pending.promise;
  };
  const media: Media = {
    available: true,
    ready: async () => {
      mediaCalls++;
      await pending.promise;
    },
    token: async () => "",
    remove: async () => {},
    sendReaction: async () => {},
    end: async () => {},
    close() {},
  };
  const app = await createApp(config, store, media);
  t.after(() => app.close());
  await app.ready();
  const requests = Array.from({ length: 256 }, () => app.inject("/api/ready"));
  await flush();
  assert.equal(databaseCalls, 1);
  assert.equal(mediaCalls, 1);
  pending.resolve();
  for (const response of await Promise.all(requests)) {
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().ok, true);
  }
  assert.equal(databaseCalls, 1);
  assert.equal(mediaCalls, 1);
});

test("meeting-server readiness requires successful authenticated room RPC and times out stalled HTTP", async (t) => {
  let status = 401;
  let payload: string | undefined;
  let stall = false;
  let requests = 0;
  const server = createServer(async (req, res) => {
    requests++;
    assert.equal(req.url, "/twirp/livekit.RoomService/ListRooms");
    assert.match(req.headers.authorization ?? "", /^Bearer /);
    let body = "";
    for await (const chunk of req) body += chunk;
    assert.deepEqual(JSON.parse(body), { names: ["covemeet-readiness-probe"] });
    if (stall) return;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(
      payload ??
        (status === 200
          ? '{"rooms":[]}'
          : '{"code":"unauthenticated","msg":"fixture private detail"}'),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as { port: number }).port;
  const config = loadConfig({
    NODE_ENV: "test",
    SESSION_SECRET: "readiness-fixture-secret-at-least-32-characters",
    LIVEKIT_URL: `http://127.0.0.1:${port}`,
    LIVEKIT_API_KEY: "fixture",
    LIVEKIT_API_SECRET: "readiness-media-fixture-secret-at-least-32-characters",
  });
  const media = new LiveMedia(config, new MemoryStore());
  t.after(() => media.close());
  await assert.rejects(media.ready());
  status = 200;
  await media.ready();
  for (const invalid of [
    "malformed private body",
    '{"rooms":null}',
    '{"code":"private-error"}',
    `{"rooms":[],"oversized":"${"x".repeat(17000)}"}`,
  ]) {
    payload = invalid;
    await assert.rejects(media.ready());
  }
  payload = undefined;
  stall = true;
  await assert.rejects(media.ready(), { name: "TimeoutError" });
  stall = false;
  await media.ready();
  assert.equal(requests, 8);
  media.close();
  await assert.rejects(media.ready());
});
