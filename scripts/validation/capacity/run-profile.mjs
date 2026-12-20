// Account-less API admission and generated RTP on an isolated fixture network.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomBytes, createHash } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { trackSignaling } from "./signaling.mjs";
import { workerExitDiagnostics } from "./worker-exit.mjs";
import {
  streams as streamValues,
  progress as mediaProgress,
  progressDiagnostics,
  sampleIntervalMs,
  delayUntil,
  projectedMemory,
  validateTURNConfiguration,
  parseCgroupCPU,
  cpuDelta,
  checkRoomState,
  hostEndComplete,
  verifyMediaStopped,
  admitBatch,
  admissionGapMs,
  burstPauseMs,
  verifyWorkerStop,
} from "./measurement.mjs";

process.umask(0o077);
const require = createRequire("/app/package.json");
const { WebSocket, WebSocketServer } = require("ws");
const { RoomServiceClient } = require("livekit-server-sdk");
const { loadConfig } = await import("/app/apps/api/dist/config.js");
const { PgStore } = await import("/app/apps/api/dist/store.js");
const { LiveMedia } = await import("/app/apps/api/dist/media.js");
const { createApp } = await import("/app/apps/api/dist/server.js");
const profile = process.env.CAPACITY_PROFILE;
assert(["meeting", "webinar", "turn-tls"].includes(profile));
const relayOnly = profile === "turn-tls",
  mode = profile === "webinar" ? "webinar" : "meeting";
const turnURL = relayOnly ? process.env.CAPACITY_TURN_URL : undefined;
if (relayOnly) validateTURNConfiguration([{ urls: [turnURL] }], turnURL);
const { SignalResponse } = require("@livekit/protocol");
const abort = new AbortController();
process.once("SIGTERM", () =>
  abort.abort(new Error("external resource/time stop")),
);
const timeout = setTimeout(
  () => abort.abort(new Error("profile time limit")),
  relayOnly ? 80_000 : mode === "webinar" ? 1_200_000 : 580_000,
);
const signal = (ms = 20000) =>
  AbortSignal.any([abort.signal, AbortSignal.timeout(ms)]);
const origin = "http://127.0.0.1:4100";
const cfg = loadConfig({
  ...process.env,
  NODE_ENV: "test",
  EDITION: "self-hosted",
  SITE_ORIGIN: origin,
  TRUST_PROXY: "127.0.0.1",
  STATIC_DIR: "/tmp/no-static",
  HOST_ABSENCE_GRACE_SECONDS: "300",
  RECORDING_ENABLED: "false",
});
const report = {
  profile,
  roomMode: mode,
  status: "running",
  startedAt: new Date().toISOString(),
  path: "real account-less API admission, cookies, signed media tokens and per-session gateway relay",
  safety: { devices: false, playback: false, externalNetwork: false },
  synthetic: {
    video: "VP8 320x180 15fps, nominal128kbit/s",
    audio: "Opus mono16kbit/s, generated PCM; counter sinks only",
  },
  limitations: [
    relayOnly
      ? "private API signaling; local TURN/TLS fixture, not external interoperability"
      : "private HTTP signaling; no external HTTPS/TURN",
    "assembled RTP samples, not decoded frames",
    "synthetic publishers and Go subscribers, not browser/mobile qualification",
    "unusable packet gaps are not a network loss estimate",
  ],
  stages: [],
  resourceSamples: [],
  workerResourceSamples: [],
  admission: { post250MaximumPerSecond: 4, highCPUBurstPauseMs: 1000 },
  ...(relayOnly
    ? { turn: { url: turnURL, relayOnly: true, validatedJoinResponses: 0 } }
    : {}),
  cleanup: {},
};
for (const file of ["video.ivf", "audio.ogg"])
  report.synthetic[file] = createHash("sha256")
    .update(await readFile(`/fixtures/${file}`))
    .digest("hex");
const resource = async () => {
  const [memory, maximumText, stat, maxCPU] = await Promise.all([
    readFile("/sys/fs/cgroup/memory.current", "utf8"),
    readFile("/sys/fs/cgroup/memory.max", "utf8"),
    readFile("/sys/fs/cgroup/cpu.stat", "utf8"),
    readFile("/sys/fs/cgroup/cpu.max", "utf8"),
  ]);
  const current = Number(memory),
    maximum = Number(maximumText),
    cpu = parseCgroupCPU(stat, maxCPU);
  assert(
    Number.isSafeInteger(current) &&
      current >= 0 &&
      Number.isSafeInteger(maximum) &&
      maximum > 0,
  );
  const node = process.cpuUsage();
  return {
    at: Date.now(),
    wallMicros: Number(process.hrtime.bigint() / 1000n),
    current,
    maximum,
    nodeCPUMicros: node.user + node.system,
    nodeRSSBytes: process.memoryUsage().rss,
    cgroupCPU: cpu,
  };
};
const check = () => abort.signal.throwIfAborted();
async function bounded(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
let store, app, worker, heartbeat, guard, room, host, mediaRoom;
const peers = [],
  sessions = new Map(),
  relays = [],
  pending = new Map();
let sequence = 2000,
  workerReady;
const workerReadyPromise = new Promise((resolve) => {
  workerReady = resolve;
});
const workerDiagnostics = workerExitDiagnostics();
let unexpectedWorkerExit;
let workerFinished = false,
  stopId,
  resourcePass,
  previousResource,
  previousWorkerResource,
  meanRunnerCores = 0,
  runnerQuotaCores = 3,
  nextAdmissionAt = 0,
  admittedCount = 0,
  activeStage;
const cpuHistory = [],
  verifiedTURNClients = new Set();
abort.signal.addEventListener(
  "abort",
  () => {
    for (const item of pending.values()) item.reject(abort.signal.reason);
    pending.clear();
  },
  { once: true },
);
function workerCall(message, ms = 15000) {
  check();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(message.id);
      reject(new Error("worker response timeout"));
    }, ms);
    pending.set(message.id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    worker.stdin.write(JSON.stringify(message) + "\n");
  });
}
class Client {
  cookie = "";
  constructor(index) {
    this.index = index;
    this.ip = `198.18.${Math.floor(index / 250)}.${(index % 250) + 1}`;
  }
  async request(method, path, body, expectedStatus) {
    const response = await fetch(origin + path, {
      method,
      redirect: "error",
      signal: signal(),
      headers: {
        Origin: origin,
        Cookie: this.cookie,
        "X-Forwarded-For": this.ip,
        ...(body === undefined
          ? {}
          : {
              "Content-Type": "application/json",
              "X-Requested-With": "MeetingPlatform",
            }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    const jar = new Map(
      this.cookie
        .split("; ")
        .filter(Boolean)
        .map((value) => {
          const at = value.indexOf("=");
          return [value.slice(0, at), value.slice(at + 1)];
        }),
    );
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0],
        at = pair.indexOf("=");
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    this.cookie = [...jar].map(([key, value]) => `${key}=${value}`).join("; ");
    if (expectedStatus !== undefined) {
      assert.equal(response.status, expectedStatus);
    } else if (!response.ok)
      throw new Error(`API rejected ${method} request: HTTP${response.status}`);
    return data;
  }
}
async function relay(client, token) {
  const targetFor = (path, protocol = "http:") => {
    const target = new URL(path, origin);
    assert.equal(target.origin, origin);
    assert(/^\/rtc(?:\/v1|\/validate)?$/.test(target.pathname));
    target.protocol = protocol;
    target.searchParams.set("access_token", token);
    return target;
  };
  const headers = {
    Origin: origin,
    Cookie: client.cookie,
    "X-Forwarded-For": client.ip,
  };
  const server = createServer(async (req, res) => {
    try {
      const response = await fetch(targetFor(req.url), {
        headers,
        redirect: "error",
        signal: signal(8000),
      });
      res.writeHead(response.status).end(await response.text());
    } catch {
      res.writeHead(502).end();
    }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const sockets = trackSignaling();
  server.on("upgrade", (req, socket, head) => {
    let target;
    try {
      target = targetFor(req.url, "ws:");
    } catch {
      return socket.destroy();
    }
    const upstream = new WebSocket(target, {
      headers,
      maxPayload: 1024 * 1024,
      handshakeTimeout: 10000,
    });
    // Failed reconnect attempts after a kick or end never reach handleUpgrade.
    sockets.watch(upstream);
    upstream.on("error", () => socket.destroy());
    upstream.on("unexpected-response", (_req, response) => {
      response.resume();
      upstream.terminate();
      socket.destroy();
    });
    upstream.once("open", () =>
      wss.handleUpgrade(req, socket, head, (local) => {
        sockets.watch(local);
        local.on("message", (data, binary) => {
          if (upstream.readyState === WebSocket.OPEN)
            upstream.send(data, { binary });
        });
        upstream.on("message", (data, binary) => {
          if (relayOnly) {
            try {
              const message = binary
                ? SignalResponse.fromBinary(data)
                : SignalResponse.fromJsonString(data.toString());
              if (
                message.message.case === "join" ||
                message.message.case === "reconnect"
              ) {
                validateTURNConfiguration(
                  message.message.value.iceServers,
                  turnURL,
                );
                verifiedTURNClients.add(client.index);
                report.turn.validatedJoinResponses = verifiedTURNClients.size;
              }
            } catch {
              abort.abort(new Error("TURN-only ICE advertisement rejected"));
              close();
              return;
            }
          }
          if (local.readyState === WebSocket.OPEN) local.send(data, { binary });
        });
        const close = () => {
          local.terminate();
          upstream.terminate();
        };
        local.on("error", close);
        local.on("close", close);
        upstream.on("close", close);
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const value = {
    url: `ws://127.0.0.1:${server.address().port}`,
    idle: sockets.idle,
    counts: sockets.counts,
    close: async () => {
      sockets.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  relays.push(value);
  return value;
}
async function addPeer(index, publisher) {
  check();
  let client, id;
  if (index === 0) {
    client = host;
    id = report.hostId;
  } else {
    client = new Client(index);
    const joined = await client.request("POST", `/api/meetings/${room}/join`, {
      name: `Synthetic${index}`,
      password: reportPassword,
    });
    id = joined.participantId;
    await host.request(
      "POST",
      `/api/meetings/${room}/participants/${id}/action`,
      { action: "admit" },
    );
    admittedCount++;
  }
  const grant = await client.request("POST", `/api/meetings/${room}/media`, {});
  const claims = JSON.parse(
    Buffer.from(grant.token.split(".")[1], "base64url").toString(),
  );
  mediaRoom ??= claims.video.room;
  assert.equal(claims.video.room, mediaRoom);
  assert.equal(
    claims.video.canPublish,
    mode === "webinar" && index > 0 ? false : true,
  );
  const bridge = await relay(client, grant.token);
  const result = await workerCall(
    { type: "join", id: index, token: grant.token, url: bridge.url, publisher },
    20000,
  );
  assert.equal(result.type, "joined");
  assert.equal(result.identity, claims.sub);
  if (relayOnly)
    assert(
      verifiedTURNClients.has(index),
      "TURN advertisement was not verified",
    );
  const peer = { index, id, identity: claims.sub, publisher };
  sessions.set(id, client);
  peers.push(peer);
  return peer;
}
// Keep session cookies out of the stream snapshots and the report.
async function pollRoom() {
  const latencies = [];
  let next = 0;
  const start = performance.now();
  async function read() {
    while (next < peers.length) {
      const index = next++;
      const wait = start + (2000 * index) / peers.length - performance.now();
      if (wait > 0) await delay(wait, undefined, { signal: abort.signal });
      const { id } = peers[index];
      const before = performance.now();
      const value = await sessions
        .get(id)
        .request("GET", `/api/meetings/${room}/state`);
      checkRoomState(
        value,
        id,
        peers.length,
        mode === "webinar" && id !== report.hostId,
      );
      latencies.push(Math.ceil(performance.now() - before));
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, peers.length) }, read));
  latencies.sort((a, b) => a - b);
  return {
    sessions: latencies.length,
    totalMs: Math.round(performance.now() - start),
    p95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1],
    maxMs: latencies.at(-1),
  };
}
const reportPassword = randomBytes(24).toString("base64url");
async function snapshot() {
  return workerCall({ type: "snapshot", id: ++sequence });
}
const streams = (snapshot) => streamValues(snapshot, peers, { relayOnly });
async function stableSnapshot() {
  for (let attempt = 0; attempt < 30; attempt++) {
    check();
    const value = await snapshot();
    try {
      streams(value);
      return value;
    } catch {}
    await delay(500, undefined, { signal: abort.signal });
  }
  throw new Error("not every subscriber received all expected sources");
}
// Stagger one request per client every two seconds at peak. Never queue
// another round on top of an overloaded API.
async function observe(halfMs, polls) {
  const start = performance.now();
  if (polls) {
    for (let i = 0; i < Math.floor(halfMs / 2000); i++) {
      await delayUntil(start + i * 2000, { signal: abort.signal });
      const result = await pollRoom();
      polls.push(result);
      assert(result.sessions === peers.length);
      assert(
        result.p95Ms < 2000,
        "State response latency exceeded a poll interval",
      );
      assert(
        performance.now() - start < (i + 1) * 2000 + 1000,
        "State polls fell more than a second behind",
      );
    }
  }
  await delayUntil(start + halfMs, { signal: abort.signal });
}

try {
  const service = new RoomServiceClient(
    cfg.livekitUrl,
    cfg.livekitKey,
    cfg.livekitSecret,
    { requestTimeout: 8 },
  );
  for (let attempt = 0; ; attempt++) {
    try {
      await service.listRooms();
      break;
    } catch {
      if (attempt >= 20) throw new Error("SFU initialization timeout");
      await delay(500, undefined, { signal: abort.signal });
    }
  }
  store = new PgStore(process.env.DATABASE_URL);
  await store.init();
  const media = new LiveMedia(cfg, store);
  const removeRoom = media.client.deleteRoom.bind(media.client);
  media.client.deleteRoom = async (name) => {
    const start = performance.now();
    const sample = { outcome: "deleted" };
    (report.roomDeletions ??= []).push(sample);
    try {
      await removeRoom(name);
    } catch (error) {
      // Store protocol categories only. SDK messages can contain room names.
      sample.outcome = [
        "not_found",
        "unavailable",
        "deadline_exceeded",
        "internal",
        "permission_denied",
      ].includes(error.code)
        ? error.code
        : error.name === "TimeoutError"
          ? "timeout"
          : "error";
      throw error;
    } finally {
      sample.elapsedMs = Math.ceil(performance.now() - start);
    }
  };
  app = await createApp(cfg, store, media);
  await app.listen({ host: "127.0.0.1", port: 4100 });
  host = new Client(0);
  const created = await host.request("POST", "/api/meetings", {
    title: "Isolated synthetic capacity",
    hostName: "Synthetic host",
    password: reportPassword,
    mode,
  });
  room = created.code;
  admittedCount = 1;
  report.hostId = (
    await host.request("POST", `/api/meetings/${room}/host`, {
      token: created.hostToken,
    })
  ).participantId;
  if (mode === "webinar") {
    const state = await host.request("GET", `/api/meetings/${room}/state`);
    await host.request("POST", `/api/meetings/${room}/webinar/start`, {
      expectedRevision: state.meeting.webinar.revision,
      expectedControlRevision: state.meeting.controlRevision,
    });
  }
  heartbeat = setInterval(
    () =>
      host
        .request("GET", `/api/meetings/${room}/state`)
        .catch(() => abort.abort(new Error("host presence failed"))),
    10000,
  );
  worker = spawn("/capacity/rtp-ramp", [], {
    env: {
      PATH: process.env.PATH,
      GOMAXPROCS: "3",
      GOMEMLIMIT: mode === "webinar" ? "1450MiB" : "1800MiB",
      ...(mode === "webinar" ? { GOGC: "55" } : {}),
      CAPACITY_PROFILE: profile,
      ...(relayOnly ? { SSL_CERT_FILE: "/fixtures/ca.crt" } : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  worker.stderr.on("data", (chunk) => workerDiagnostics.drain(chunk));
  worker.stderr.on("error", () => {});
  worker.stdin.on("error", () => abort.abort(new Error("worker input closed")));
  worker.on("error", () => abort.abort(new Error("worker start failed")));
  worker.on("exit", (code, signal) => {
    if (stopId === undefined) {
      unexpectedWorkerExit = { code, signal };
      abort.abort(new Error("worker exited unexpectedly"));
    }
  });
  const lines = createInterface({ input: worker.stdout });
  void (async () => {
    for await (const line of lines) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        abort.abort(new Error("invalid worker protocol"));
        continue;
      }
      if (message.type === "ready") {
        workerReady(message);
        continue;
      }
      if (message.type === "resource") {
        try {
          assert(
            Number.isSafeInteger(message.wallMicros) &&
              message.wallMicros >= 0 &&
              Number.isSafeInteger(message.cpuMicros) &&
              message.cpuMicros >= 0,
          );
          if (previousWorkerResource)
            message.delta = cpuDelta(previousWorkerResource, message);
          previousWorkerResource = message;
          report.workerResourceSamples.push(message);
        } catch {
          abort.abort(new Error("invalid worker CPU metrics"));
        }
        continue;
      }
      if (message.type === "finished") {
        verifyWorkerStop(message, stopId);
        workerFinished = true;
        continue;
      }
      if (message.type === "fault") {
        abort.abort(new Error(`worker ${message.failure}`));
        continue;
      }
      const item = pending.get(message.id);
      if (!item) {
        abort.abort(new Error("unexpected worker response"));
        continue;
      }
      pending.delete(message.id);
      item.resolve(message);
    }
  })().catch(() => abort.abort(new Error("worker output failed")));
  report.worker = await bounded(
    workerReadyPromise,
    10000,
    "worker initialization timeout",
  );
  guard = setInterval(() => {
    if (resourcePass) return;
    resourcePass = (async () => {
      const value = await resource();
      if (previousResource) {
        value.nodeCPU = cpuDelta(
          {
            wallMicros: previousResource.wallMicros,
            cpuMicros: previousResource.nodeCPUMicros,
          },
          { wallMicros: value.wallMicros, cpuMicros: value.nodeCPUMicros },
        );
        value.cgroupDelta = cpuDelta(
          {
            wallMicros: previousResource.wallMicros,
            ...previousResource.cgroupCPU,
          },
          { wallMicros: value.wallMicros, ...value.cgroupCPU },
        );
        cpuHistory.push(value.cgroupDelta.cpuCores);
        if (cpuHistory.length > 3) cpuHistory.shift();
        meanRunnerCores =
          cpuHistory.reduce((sum, n) => sum + n, 0) / cpuHistory.length;
      }
      runnerQuotaCores = value.cgroupCPU.quotaCores;
      previousResource = value;
      report.resourceSamples.push(value);
      if (value.current >= value.maximum * 0.8)
        abort.abort(new Error("resource cap: runner memory80percent"));
    })()
      .catch(() => abort.abort(new Error("resource guard unavailable")))
      .finally(() => {
        resourcePass = undefined;
      });
  }, 1000);
  const baselineMemory = (await resource()).current;
  const targets = relayOnly
    ? [3]
    : profile === "meeting"
      ? [2, 10, 25, 50, 100]
      : [2, 11, 26, 51, 101, 251, 501, 751, 1001];
  for (const target of targets) {
    activeStage = { target, phase: "admission" };
    check();
    const memory = await resource();
    if (peers.length >= 25) {
      if (
        projectedMemory(baselineMemory, memory.current, peers.length, target) >
        memory.maximum * 0.75
      )
        throw new Error("resource cap: next cohort memory projection");
    }
    const additions = [];
    for (let index = peers.length; index < target; index++)
      additions.push(index);
    // Four independent client sessions in flight, below the password-work cap.
    for (let at = 0; at < additions.length; at += 4) {
      const pauseMs = burstPauseMs(meanRunnerCores, runnerQuotaCores);
      if (pauseMs) await delay(pauseMs, undefined, { signal: abort.signal });
      await admitBatch(
        additions.slice(at, at + 4),
        async (index) => {
          const gap = admissionGapMs(profile, index);
          if (gap) {
            const now = performance.now(),
              wait = Math.max(0, nextAdmissionAt - now);
            nextAdmissionAt = Math.max(now, nextAdmissionAt) + gap;
            if (wait) await delay(wait, undefined, { signal: abort.signal });
          }
          return addPeer(
            index,
            index === 0 || (profile === "meeting" && index >= 2 && index < 10),
          );
        },
        abort,
      );
    }
    activeStage.phase = "warming";
    if (target > 250) await delay(3000, undefined, { signal: abort.signal });
    const first = await stableSnapshot();
    const halfMs = target === targets.at(-1) ? 15000 : 5000;
    const statePoll = target === targets.at(-1) ? [] : undefined;
    if (statePoll) activeStage.statePoll = statePoll;
    activeStage.phase = "first-half";
    await observe(halfMs, statePoll);
    const midpoint = await snapshot();
    activeStage.phase = "second-half";
    await observe(halfMs, statePoll);
    const last = await snapshot();
    activeStage.phase = "validation";
    const serverPeers = await service.listParticipants(mediaRoom);
    assert.equal(serverPeers.length, peers.length);
    const serverIdentities = new Set(serverPeers.map((p) => p.identity));
    for (const peer of peers) assert(serverIdentities.has(peer.identity));
    const apiState = await host.request("GET", `/api/meetings/${room}/state`);
    assert.equal(apiState.meeting.attendeeCount, peers.length);
    const snapshotFile = `stage-${target}-snapshots.json`;
    await writeFile(
      `/results/${snapshotFile}`,
      JSON.stringify({ peers, baseline: first, midpoint, final: last }) + "\n",
      { mode: 0o600 },
    );
    const firstHalfMs = sampleIntervalMs(first, midpoint, halfMs);
    const secondHalfMs = sampleIntervalMs(midpoint, last, halfMs);
    const validateHalf = (before, after, elapsedMs, half) => {
      try {
        return mediaProgress(before, after, peers, { relayOnly, elapsedMs });
      } catch (error) {
        try {
          activeStage.mediaDiagnostics = {
            half,
            ...progressDiagnostics(before, after, peers, {
              relayOnly,
              elapsedMs,
            }),
          };
        } catch {
          activeStage.mediaDiagnostics = { half, evidence: "unavailable" };
        }
        throw error;
      }
    };
    const stage = {
      totalPeers: peers.length,
      publishers: peers.filter((p) => p.publisher).length,
      subscribers: peers.filter((p) => !p.publisher).length,
      measuredMs: firstHalfMs + secondHalfMs,
      firstHalfMs,
      secondHalfMs,
      configuredMinimumMs: halfMs * 2,
      serverParticipants: serverPeers.length,
      snapshotFile,
      firstHalf: validateHalf(first, midpoint, firstHalfMs, "first"),
      secondHalf: validateHalf(midpoint, last, secondHalfMs, "second"),
      statePoll,
      resource: await resource(),
      status: "passed",
    };
    const relations = (
      await store.pool.query(
        `SELECT
      pg_database_size(current_database())::text AS database_bytes,
      pg_total_relation_size('meetings')::text AS meeting_total_bytes,
      pg_relation_size('meetings')::text AS heap_bytes,
      pg_indexes_size('meetings')::text AS index_bytes,
      (SELECT CASE WHEN reltoastrelid=0 THEN 0 ELSE pg_total_relation_size(reltoastrelid) END FROM pg_class WHERE oid='meetings'::regclass)::text AS toast_bytes,
      (SELECT octet_length(data::text) FROM meetings WHERE code=$1)::text AS current_logical_bytes,
      (SELECT pg_column_size(data) FROM meetings WHERE code=$1)::text AS current_stored_datum_bytes`,
        [room],
      )
    ).rows[0];
    const tableStats = (
      await store.pool.query(
        `SELECT n_tup_ins,n_tup_upd,n_dead_tup,vacuum_count,autovacuum_count,last_autovacuum FROM pg_stat_user_tables WHERE relname='meetings'`,
      )
    ).rows[0];
    const walStats = (
      await store.pool.query(
        `SELECT wal_records::text,wal_fpi::text,wal_bytes::text FROM pg_stat_wal`,
      )
    ).rows[0];
    stage.postgres = { relations, tableStats, walStats };
    report.stages.push(stage);
    console.log(JSON.stringify({ type: "stage", ...stage }));
    await writeFile(
      "/results/report.json",
      JSON.stringify(report, null, 2) + "\n",
      { mode: 0o600 },
    );
  }
  // Keep all clients connected until the host ends the room. The fallback
  // cleanup below must never turn a failed host action into a passing result.
  check();
  clearInterval(heartbeat);
  const ready = await workerCall({ type: "expect-end", id: ++sequence });
  check();
  assert.equal(ready.type, "expect-end");
  assert.equal(ready.peers, peers.length);
  assert.equal(relays.length, peers.length);
  assert(
    relays.every((r) => r.counts().open === 2),
    "Missing signaling pair before host end",
  );
  activeStage = { target: peers.length, phase: "host-end" };
  const closed = () => relays.every((relay) => relay.idle());
  const ending = performance.now();
  const deadline = setTimeout(
    () => abort.abort(new Error("Host end cleanup exceeded 15 seconds")),
    15000,
  );
  try {
    const base = `/api/meetings/${room}`;
    const end = await host.request("POST", base + "/end", {});
    assert.equal(end.ok, true);
    assert.equal(typeof end.cleanupPending, "boolean");
    activeStage.initiallyPending = end.cleanupPending;
    const guest = sessions.get(peers.at(-1).id);
    await guest.request("POST", base + "/media", {}, 410);
    await new Client(2000).request(
      "POST",
      base + "/join",
      {
        name: "Late guest",
        password: reportPassword,
      },
      410,
    );
    // HTTP 202 means the room is closed to new admissions while the server
    // retries cleanup. Never retry the end action or disconnect clients here.
    let settled;
    do {
      check();
      const { meeting } = await host.request("GET", base + "/state");
      activeStage.cleanupPending = meeting.cleanupPending;
      settled = hostEndComplete(meeting, closed());
      if (!settled) await delay(500, undefined, { signal: abort.signal });
    } while (!settled);
    const ended = await store.get(room);
    assert(ended.ended && ended.locked && ended.cleanupPending === false);
    assert(!ended.participants.some((p) => p.enforcementPending));
    const names = [ended.room, ended.webinar?.backstageRoom].filter(Boolean);
    assert.equal(
      (await service.listRooms(names)).length,
      0,
      "Media room survived host end",
    );
    const drain = () => workerCall({ type: "drain", id: ++sequence });
    const first = await drain();
    await delayUntil(performance.now() + 1000, { signal: abort.signal });
    activeStage.mediaQuietMs = verifyMediaStopped(
      first,
      await drain(),
      peers.length,
    );
    check();
  } finally {
    clearTimeout(deadline);
  }
  activeStage.signaling = relays.reduce((total, relay) => {
    const counts = relay.counts();
    for (const key of Object.keys(counts))
      total[key] = (total[key] ?? 0) + counts[key];
    return total;
  }, {});
  assert(closed(), "Signaling sockets remained open after host end");
  assert(performance.now() - ending < 15000, "Host end exceeded 15 seconds");
  check();
  report.hostEnd = {
    closedSignalingSessions: peers.length,
    mediaQuietMs: activeStage.mediaQuietMs,
    initiallyPending: activeStage.initiallyPending,
    deniedNewJoin: true,
    deniedMediaRenewal: true,
    signaling: activeStage.signaling,
    elapsedMs: Math.ceil(performance.now() - ending),
    cleanupPending: false,
  };
  report.status = "passed";
} catch (error) {
  let external;
  try {
    external = JSON.parse(await readFile("/results/guard-event.json", "utf8"));
  } catch {}
  report.status =
    /resource cap/.test(error.message) || external
      ? "resource-capped"
      : "failed";
  report.failure = external?.reason || error.message;
  report.residualStage = {
    ...activeStage,
    joined: peers.length,
    admitted: admittedCount,
    pendingResponses: pending.size,
  };
  console.log(
    JSON.stringify({
      type: "failure",
      status: report.status,
      reason: report.failure,
      residualStage: report.residualStage,
    }),
  );
} finally {
  clearTimeout(timeout);
  clearInterval(heartbeat);
  clearInterval(guard);
  for (const item of pending.values())
    item.reject(new Error("capacity cleanup"));
  pending.clear();
  if (worker) {
    if (worker.exitCode === null && worker.signalCode === null) {
      const closed = once(worker, "close");
      stopId = ++sequence;
      worker.stdin.end(JSON.stringify({ type: "stop", id: stopId }) + "\n");
      // The worker has a 15-second deadline covering joins and disconnects.
      try {
        await bounded(closed, 18000, "worker cleanup timeout");
      } catch {
        worker.kill("SIGKILL");
        await bounded(closed, 2000, "worker did not exit").catch(() => {});
      }
    }
    // stderr can finish draining after exit; attach only safe categories to the
    // preserved failure record, without replacing the original abort reason.
    if (unexpectedWorkerExit) {
      if (!worker.stderr.readableEnded && !worker.stderr.destroyed)
        await bounded(once(worker.stderr, "end"), 250, "stderr drain timeout")
          .catch(() => {});
      report.residualStage ??= {};
      report.residualStage.workerExit = workerDiagnostics.describe(
        unexpectedWorkerExit.code,
        unexpectedWorkerExit.signal,
      );
    }
    report.cleanup.worker = workerFinished && worker.exitCode === 0;
  }
  try {
    await bounded(
      Promise.all(relays.map((r) => r.close())),
      3000,
      "relay cleanup timeout",
    );
    report.cleanup.relays = true;
  } catch {
    report.cleanup.relays = false;
  }
  if (room) {
    try {
      const sfu = new RoomServiceClient(
        cfg.livekitUrl,
        cfg.livekitKey,
        cfg.livekitSecret,
        { requestTimeout: 10 },
      );
      const owned = await store.get(room);
      const names = [owned.room, owned.webinar?.backstageRoom].filter(Boolean);
      const rooms = await sfu.listRooms(names);
      // An empty room may auto-close between the list and the delete.
      await Promise.allSettled(
        rooms
          .filter((r) => names.includes(r.name))
          .map((r) => sfu.deleteRoom(r.name)),
      );
      report.cleanup.rooms = (await sfu.listRooms(names)).length === 0;
    } catch {
      report.cleanup.rooms = false;
    }
  }
  try {
    await bounded(app?.close(), 5000, "API cleanup timeout");
    report.cleanup.api = true;
  } catch {
    report.cleanup.api = false;
  }
  report.finishedAt = new Date().toISOString();
  delete report.hostId;
  await writeFile(
    "/results/report.json",
    JSON.stringify(report, null, 2) + "\n",
    { mode: 0o600 },
  );
  console.log(
    JSON.stringify({
      type: "completed",
      status: report.status,
      lastPassed: report.stages.at(-1)?.totalPeers ?? 0,
      cleanup: report.cleanup,
    }),
  );
  const exitCode =
    report.status === "passed" && Object.values(report.cleanup).every(Boolean)
      ? 0
      : report.status === "resource-capped"
        ? 2
        : 1;
  process.exit(exitCode);
}
