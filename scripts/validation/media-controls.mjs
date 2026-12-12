import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";
import {
  EgressClient,
  EgressStatus,
  RoomServiceClient,
  TrackSource as ServerSource,
} from "livekit-server-sdk";
import { WebSocket, WebSocketServer } from "ws";

// Device access and playback are never used. Audio markers require the isolated recording opt-in.
process.umask(0o077);
process.env.RUST_LOG = "error";
const {
  Room,
  RoomEvent,
  AudioSource, AudioFrame, AudioStream, LocalAudioTrack,
  TrackKind,
  VideoStream,
  VideoSource,
  VideoFrame,
  LocalVideoTrack,
  TrackPublishOptions,
  TrackSource,
  VideoBufferType,
  IceTransportType,
  ContinualGatheringPolicy,
  dispose,
} = await import("@livekit/rtc-node");
const envPath = process.env.VALIDATION_ENV_FILE || ".env";
const env = { ...parseEnv(await readFile(envPath, "utf8")), ...process.env };
const webinarRecording = env.VALIDATION_WEBINAR_RECORDING === "true";
const webinarAudio = env.VALIDATION_WEBINAR_AUDIO === "true";
assert(!webinarAudio || webinarRecording, "Synthetic audio requires isolated webinar recording mode");
const recordingAudio = webinarAudio ? await import("./recording-audio.mjs") : undefined;
assert(!webinarRecording || env.VALIDATION_RECORDING !== "true",
  "Run webinar recording separately from the ordinary recording cycle");
const runAbort = new AbortController();
let cleaningUp = false;
const requestSignal = (ms) => cleaningUp ? AbortSignal.timeout(ms) :
  AbortSignal.any([runAbort.signal, AbortSignal.timeout(ms)]);
const checkRun = () => { if (!cleaningUp) runAbort.signal.throwIfAborted(); };
const forcedRelay = env.VALIDATION_TURN_TRANSPORT;
assert(
  !forcedRelay || ["udp", "tls"].includes(forcedRelay),
  "VALIDATION_TURN_TRANSPORT must be udp or tls",
);
const apiOrigin =
  env.VALIDATION_API_URL || env.SITE_ORIGIN || "http://localhost:5173";
const browserOrigin = env.SITE_ORIGIN || apiOrigin;
const sfuUrl =
  env.VALIDATION_LIVEKIT_URL || env.LIVEKIT_URL || "http://127.0.0.1:7880";
for (const value of [apiOrigin, browserOrigin, sfuUrl]) {
  const hostname = new URL(value).hostname;
  assert(
    ["localhost", "127.0.0.1", "[::1]", "livekit", "core"].includes(hostname) ||
      hostname.endsWith(".localhost"),
    "Validation accepts only local test endpoints",
  );
}
assert(
  env.LIVEKIT_API_KEY && (env.LIVEKIT_API_SECRET || env.LIVEKIT_SECRET),
  "Local SFU credentials are required",
);
const sfu = new RoomServiceClient(
  sfuUrl,
  env.LIVEKIT_API_KEY,
  env.LIVEKIT_API_SECRET || env.LIVEKIT_SECRET,
);
const egress = new EgressClient(sfuUrl, env.LIVEKIT_API_KEY,
  env.LIVEKIT_API_SECRET || env.LIVEKIT_SECRET);
let recordingOwner;
const runId = randomUUID();
const reportPath = path.resolve(
  env.VALIDATION_REPORT || `test-results/media-controls-${runId}.json`,
);
await mkdir(path.dirname(reportPath), { recursive: true });
const report = {
  runId,
  startedAt: new Date().toISOString(),
  result: "running",
  endpoints: { api: apiOrigin, gateway: browserOrigin, sfu: sfuUrl },
  safety: {
    generatedVideoOnly: !webinarAudio,
    ...(webinarAudio ? { generatedAudioMarkers: true } : {}),
    audioSources: 0,
    deviceAccess: false,
    mediaPlayback: false,
  },
  scope:
    "Isolated meetings and webinar; authorization, screen sharing, host handoff and broadcast isolation, not load or browser UX",
  requiredMediaRoute: forcedRelay
    ? `TURN/${forcedRelay.toUpperCase()} relay`
    : "any ICE route",
  limitations: [
    webinarAudio ? "Only generated stage/backstage audio markers are sent to the isolated recording; no device or playback is used." : "No audio is generated. Microphone restrictions are checked against signed grants and SFU permissions; audible/audio-packet delivery is not tested.",
  ],
  checks: [],
  cleanup: {},
};
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    runAbort.abort(new Error("Fixture interrupted"));
    report.failure ??= { stage: "interrupted", message: "Fixture interrupted" };
    report.result = "failed";
    process.exitCode = 1;
  });
async function checkpoint(name, evidence = {}) {
  report.checks.push({
    name,
    passed: true,
    at: new Date().toISOString(),
    ...evidence,
  });
  await save();
  console.log(`PASS ${name}`);
}
async function save() {
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", {
    mode: 0o600,
  });
}
async function until(name, work, timeout = 12_000, interval = 150) {
  const deadline = Date.now() + timeout;
  do {
    checkRun();
    const value = await work();
    if (value) return value;
    await delay(interval);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${name}`);
}
async function bounded(promise, label, timeout = 15_000) {
  let timer;
  checkRun();
  try {
    const result = await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out: ${label}`)),
          timeout,
        );
      }),
    ]);
    checkRun();
    return result;
  } finally {
    clearTimeout(timer);
  }
}
class Client {
  cookies = new Map();
  header() {
    return [...this.cookies]
      .map(([key, value]) => `${key}=${value}`)
      .join("; ");
  }
  async call(
    route,
    body,
    method = body === undefined ? "GET" : "POST",
    expected = 200,
  ) {
    const response = await fetch(`${apiOrigin}/api${route}`, {
      method,
      redirect: "error",
      signal: requestSignal(15_000),
      headers: {
        Origin: browserOrigin,
        Cookie: this.header(),
        "Content-Type": "application/json",
        "X-Requested-With": "MeetingPlatform",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";", 1)[0],
        index = pair.indexOf("=");
      this.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const result = await response.json();
    assert.equal(
      response.status,
      expected,
      `${method} ${route.split("/").at(-1)}: ${result.error || response.status}`,
    );
    return result;
  }
}

// rtc-node cannot attach a browser cookie. A loopback-only relay adds exactly
// the current test client's cookie and Origin while keeping the real gateway
// and its authorization checks in the signaling path. It never mints tokens.
async function relay(gatewayUrl, cookies, token) {
  const diagnostics = [];
  const targetFor = (requestUrl) => {
    const incoming = new URL(requestUrl, "http://localhost");
    const target = new URL(gatewayUrl);
    target.pathname = incoming.pathname;
    target.search = incoming.search;
    return target;
  };
  const server = createServer(async (req, res) => {
    const target = targetFor(req.url);
    target.protocol = target.protocol === "wss:" ? "https:" : "http:";
    diagnostics.push({ method: req.method, path: target.pathname });
    if (
      req.method !== "GET" ||
      !/^\/rtc(?:\/v1)?\/validate$/.test(target.pathname)
    ) {
      res.writeHead(404).end();
      return;
    }
    target.pathname = "/rtc/validate";
    target.searchParams.set("access_token", token);
    try {
      const response = await fetch(target, {
        headers: { Origin: browserOrigin, Cookie: cookies },
        signal: requestSignal(8000),
      });
      res.writeHead(response.status).end(await response.text());
    } catch {
      res.writeHead(502).end();
    }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const sockets = new Set();
  server.on("upgrade", (req, socket, head) => {
    const target = targetFor(req.url);
    // rtc-node v1 uses header auth; browser clients use this query parameter.
    target.searchParams.set("access_token", token);
    diagnostics.push({ method: "upgrade", path: target.pathname });
    if (!/^\/rtc(?:\/v1)?$/.test(target.pathname)) return socket.destroy();
    const upstream = new WebSocket(target, {
      headers: { Origin: browserOrigin, Cookie: cookies },
      maxPayload: 1024 * 1024,
      handshakeTimeout: 10_000,
    });
    sockets.add(upstream);
    upstream.on("error", () => socket.destroy());
    upstream.on("unexpected-response", (_request, response) => {
      diagnostics.push({
        path: target.pathname,
        gatewayStatus: response.statusCode,
      });
      socket.end(
        `HTTP/1.1 ${response.statusCode} Rejected\r\nConnection: close\r\n\r\n`,
      );
      response.resume();
      upstream.terminate();
    });
    upstream.on("open", () =>
      wss.handleUpgrade(req, socket, head, (client) => {
        sockets.add(client);
        client.on("message", (data, binary) => {
          if (upstream.readyState === WebSocket.OPEN)
            upstream.send(data, { binary });
        });
        upstream.on("message", (data, binary) => {
          if (client.readyState === WebSocket.OPEN)
            client.send(data, { binary });
        });
        const close = () => {
          client.terminate();
          upstream.terminate();
          sockets.delete(client);
          sockets.delete(upstream);
        };
        client.on("close", close);
        client.on("error", close);
        upstream.on("close", close);
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    diagnostics,
    url: `ws://127.0.0.1:${server.address().port}`,
    close: async () => {
      for (const socket of sockets) socket.terminate();
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
const peers = new Set();
const roomNames = new Set();
function claims(grant) {
  return JSON.parse(
    Buffer.from(grant.token.split(".")[1], "base64url").toString(),
  );
}
async function connect(client, grant, receiveVideo = false) {
  const token = claims(grant);
  roomNames.add(token.video.room);
  const bridge = await relay(grant.url, client.header(), grant.token);
  const room = new Room();
  const peer = {
    room,
    bridge,
    id: token.sub,
    roomName: token.video.room,
    grant,
    stop: false,
    frames: 0,
    closed: false,
    decoded: new Map(),
    readers: new Map(),
    decodeTasks: [],
  };
  if (receiveVideo) {
    const cancel = (sid) => {
      const reader = peer.readers.get(sid);
      peer.readers.delete(sid);
      void reader?.cancel().catch(() => {});
    };
    room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      const audio = track.kind === TrackKind.KIND_AUDIO && peer.monitor;
      if ((!audio && track.kind !== TrackKind.KIND_VIDEO) || !publication.sid) return;
      if (audio && audio.identity !== participant.identity) {
        audio.unexpected = true;
        return;
      }
      cancel(publication.sid);
      const reader = audio
        ? new AudioStream(track, { sampleRate: 48000, numChannels: 1, frameSizeMs: 20 }).getReader()
        : new VideoStream(track).getReader();
      peer.readers.set(publication.sid, reader);
      peer.decodeTasks.push(
        (async () => {
          try {
            while (!peer.closed) {
              const { done, value } = await reader.read();
              if (done || peer.closed) break;
              if (audio) {
                audio.scan.push(Buffer.from(value.data.buffer, value.data.byteOffset, value.data.byteLength));
                continue;
              }
              peer.decoded.set(
                participant.identity,
                (peer.decoded.get(participant.identity) ?? 0) + 1,
              );
            }
          } finally {
            await reader.cancel().catch(() => {});
            if (peer.readers.get(publication.sid) === reader)
              peer.readers.delete(publication.sid);
          }
        })().catch(() => { if (audio && !peer.closed) audio.failed = true; }),
      );
    });
    room.on(RoomEvent.TrackUnsubscribed, (_track, publication) =>
      cancel(publication.sid),
    );
  }
  peers.add(peer);
  try {
    await bounded(
      room.connect(bridge.url, grant.token, {
        autoSubscribe: receiveVideo,
        dynacast: false,
        ...(forcedRelay
          ? {
              rtcConfig: {
                iceTransportType: IceTransportType.TRANSPORT_RELAY,
                // Keep the SDK default: authenticated ICE servers arrive after signaling joins.
                continualGatheringPolicy:
                  ContinualGatheringPolicy.GATHER_CONTINUALLY,
                iceServers: [], // Retain the SFU's authenticated ICE server grants.
              },
            }
          : {}),
      }),
      "SDK connection",
    );
  } catch (error) {
    report.relayFailure = bridge.diagnostics;
    await close(peer);
    throw error;
  }
  await until("SFU participant admission", () => member(peer));
  return peer;
}
async function member(peer) {
  try {
    return (await sfu.listParticipants(peer.roomName)).find(
      (p) => p.identity === peer.id,
    );
  } catch (error) {
    if (/not found|does not exist/i.test(String(error))) return undefined;
    throw error;
  }
}
async function publish(peer, screenShare = false, marker) {
  const source = new VideoSource(160, 90);
  peer.track = LocalVideoTrack.createVideoTrack(
    "Silent validation video",
    source,
  );
  const options = new TrackPublishOptions();
  options.source = screenShare
    ? TrackSource.SOURCE_SCREENSHARE
    : TrackSource.SOURCE_CAMERA;
  await bounded(
    peer.room.localParticipant.publishTrack(peer.track, options),
    screenShare ? "screen-share publication" : "camera publication",
    8000,
  );
  peer.framesTask = (async () => {
    while (!peer.stop) {
      const data = new Uint8Array(160 * 90 * 4);
      for (let i = 0; i < data.length; i += 4) {
        data[i] = marker?.[0] ?? (peer.frames * 13) % 255;
        data[i + 1] = marker?.[1] ?? 120;
        data[i + 2] = marker?.[2] ?? 70;
        data[i + 3] = 255;
      }
      source.captureFrame(new VideoFrame(data, 160, 90, VideoBufferType.RGBA));
      peer.frames++;
      await delay(100);
    }
  })();
  const expectedSource = screenShare
    ? ServerSource.SCREEN_SHARE
    : ServerSource.CAMERA;
  const p = await until("SFU video track", async () => {
    const value = await member(peer);
    return value?.tracks.some((t) => t.source === expectedSource) &&
      peer.frames >= 5
      ? value
      : false;
  });
  assert(
    p.tracks.every((track) => track.type === 1),
    "Unexpected audio track exists",
  );
  peer.transportEvidence = await until(
    "video RTP bytes and negotiated DTLS/SRTP",
    async () => {
      const stats = (await peer.room.getRtcStats()).publisherStats;
      const videoBytesSent = stats
        .filter((entry) => entry.stats.case === "outboundRtp")
        .reduce(
          (sum, entry) => sum + Number(entry.stats.value.sent?.bytesSent || 0),
          0,
        );
      const transport = stats.find(
        (entry) =>
          entry.stats.case === "transport" &&
          entry.stats.value.transport?.dtlsState === 2,
      )?.stats.value.transport;
      const pair = stats.find(
        (entry) =>
          entry.stats.case === "candidatePair" &&
          entry.stats.value.rtc?.id === transport?.selectedCandidatePairId,
      )?.stats.value.candidatePair;
      const candidate = stats.find(
        (entry) =>
          entry.stats.case === "localCandidate" &&
          entry.stats.value.rtc?.id === pair?.localCandidateId,
      )?.stats.value.candidate;
      if (videoBytesSent > 0 && candidate && forcedRelay) {
        assert.equal(
          candidate.candidateType,
          3,
          "Media bypassed the required TURN relay",
        );
        assert.equal(
          candidate.relayProtocol,
          forcedRelay === "tls" ? 2 : 0,
          `TURN media did not select ${forcedRelay.toUpperCase()} transport`,
        );
      }
      return videoBytesSent > 0 && transport?.srtpCipher && candidate
        ? {
            videoBytesSent,
            dtlsConnected: true,
            dtlsCipher: transport.dtlsCipher,
            srtpCipher: transport.srtpCipher,
            selectedCandidateType:
              ["host", "srflx", "prflx", "relay"][candidate.candidateType] ??
              "unknown",
            relayProtocol:
              ["udp", "tcp", "tls"][candidate.relayProtocol] ?? null,
          }
        : false;
    },
  );
  return p;
}
async function videoBytes(peer) {
  const stats = (await peer.room.getRtcStats()).publisherStats;
  if (recordingAudio) return recordingAudio.outboundMediaBytes(stats, "video");
  return stats
    .filter((entry) => entry.stats.case === "outboundRtp")
    .reduce(
      (sum, entry) => sum + Number(entry.stats.value.sent?.bytesSent || 0),
      0,
    );
}
async function decoded(peer, publisher, label) {
  return until(
    label,
    () =>
      (peer.decoded.get(publisher.id) ?? 0) >= 5 &&
      peer.decoded.get(publisher.id),
  );
}
async function privateVideoExcluded(
  audience,
  backstage,
  stagePeer,
  label,
  retiredIdentity,
) {
  // Sample after the room transition; old cached publish-time stats cannot prove continuity.
  const sentBefore = await videoBytes(backstage);
  const stageBefore = audience.decoded.get(stagePeer.id) ?? 0;
  await delay(300); // Allow already-decoded/in-flight frames from a retired stage track to drain.
  const retiredBefore = retiredIdentity
    ? (audience.decoded.get(retiredIdentity) ?? 0)
    : 0;
  await delay(1500);
  const sentAfter = await videoBytes(backstage);
  assert(
    sentAfter > sentBefore,
    "Backstage source did not send RTP during the negative observation",
  );
  assert(
    (audience.decoded.get(stagePeer.id) ?? 0) > stageBefore,
    "Audience stage reception stalled during the isolation check",
  );
  assert.equal(
    audience.decoded.get(backstage.id) ?? 0,
    0,
    "Audience decoded backstage video",
  );
  assert.equal(
    audience.room.remoteParticipants.has(backstage.id),
    false,
    "Audience discovered the private backstage identity",
  );
  if (retiredIdentity)
    assert.equal(
      audience.decoded.get(retiredIdentity) ?? 0,
      retiredBefore,
      "Audience kept decoding the retired stage connection",
    );
  await checkpoint(label, {
    backstageVideoBytesBefore: sentBefore,
    backstageVideoBytesAfter: sentAfter,
    stageFramesBefore: stageBefore,
    stageFramesAfter: audience.decoded.get(stagePeer.id),
    backstageFramesDecoded: 0,
    ...(retiredIdentity ? { retiredStageFramesUnchanged: true } : {}),
    negativeObservationMilliseconds: 1500,
  });
}
async function deniedScreenShare(peer) {
  const track = LocalVideoTrack.createVideoTrack(
    "Denied screen-share validation",
    new VideoSource(160, 90),
  );
  const options = new TrackPublishOptions();
  options.source = TrackSource.SOURCE_SCREENSHARE;
  let accepted = false;
  try {
    try {
      await bounded(
        peer.room.localParticipant.publishTrack(track, options),
        "prohibited screen-share publication",
        8000,
      );
      accepted = true;
    } catch {}
    assert.equal(
      accepted,
      false,
      "SFU accepted screen sharing without permission",
    );
    assert.equal(
      (await member(peer)).tracks.some(
        (entry) => entry.source === ServerSource.SCREEN_SHARE,
      ),
      false,
    );
  } finally {
    await track.close().catch(() => {});
  }
}
async function close(peer) {
  if (peer.closed) return;
  peer.closed = true;
  peer.stop = true;
  if (peer.recordingAudio) await bounded(peer.recordingAudio.close(), "recording audio close", 8000).catch(() => {});
  await peer.framesTask;
  await peer.track?.close().catch(() => {});
  await Promise.allSettled(
    [...peer.readers.values()].map((reader) => reader.cancel()),
  );
  await peer.room.disconnect().catch(() => {});
  await peer.bridge.close();
  await Promise.allSettled(peer.decodeTasks);
  peers.delete(peer);
}
async function removed(peer, label) {
  const start = Date.now();
  await until(`${label} SFU disconnect`, async () => !(await member(peer)));
  await delay(300);
  assert.equal(
    await member(peer),
    undefined,
    "Participant returned without new authority",
  );
  await checkpoint(label, {
    sfuParticipantRemoved: true,
    previouslyPublishedFrames: peer.frames,
    mediaTransport: peer.transportEvidence,
    observedMilliseconds: Date.now() - start,
  });
  await close(peer);
}
async function deniedGateway(
  client,
  grant,
  label,
  { withCookie = true, origin = browserOrigin, acceptedStatuses = [403] } = {},
) {
  const gatewayStatuses = {};
  for (const path of ["/rtc", "/rtc/v1"]) {
    const target = new URL(path, grant.url);
    target.searchParams.set("access_token", grant.token);
    const status = await bounded(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(target, {
          headers: {
            Origin: origin,
            ...(withCookie ? { Cookie: client.header() } : {}),
          },
          handshakeTimeout: 8000,
        });
        ws.on("unexpected-response", (_req, response) => {
          resolve(response.statusCode);
          response.resume();
          ws.terminate();
        });
        ws.on("open", () => {
          ws.terminate();
          reject(new Error(`${label}: gateway admitted forbidden token`));
        });
        ws.on("error", reject);
      }),
      "gateway denial",
    );
    assert(
      acceptedStatuses.includes(status),
      `${label} at ${path}: received ${status}`,
    );
    gatewayStatuses[path] = status;
  }
  await checkpoint(label, { gatewayStatuses });
}

// Match only this run's exact composite output before observing/stopping Egress.
async function ownedEgress(owner, cleanup = false) {
  const rooms = cleanup ? [owner.stageRoom, owner.backstageRoom] : [owner.stageRoom];
  const jobs = (await Promise.all(rooms.map((roomName) =>
    bounded(egress.listEgress({ roomName }), "recording jobs")))).flat();
  assert(jobs.length <= 4, "Unexpected recorder count");
  const expected = `${env.EGRESS_FILE_ROOT || "/recordings"}/raw/${owner.id}.mp4`;
  const matches = jobs.filter((job) => {
    if (!rooms.includes(job.roomName) || (!cleanup && job.roomName === owner.backstageRoom)) return false;
    const request = job.request;
    return (request.case === "roomComposite" &&
      (request.value.fileOutputs.some((output) => output.filepath === expected) ||
       (request.value.output.case === "file" && request.value.output.value.filepath === expected))) ||
      (request.case === "egress" && request.value.outputs.some((output) =>
        output.config.case === "file" && output.config.value.filepath === expected)) ||
      job.fileResults.some((output) => output.filename === expected || output.location === expected);
  });
  if (!cleanup) assert.equal(matches.length, jobs.length, "Unowned recorder in fixture room");
  return matches;
}
const egressTerminal = (job) => [EgressStatus.EGRESS_COMPLETE, EgressStatus.EGRESS_FAILED,
  EgressStatus.EGRESS_ABORTED, EgressStatus.EGRESS_LIMIT_REACHED].includes(job.status);
async function cleanupWebinarRecording() {
  const owner = recordingOwner;
  if (!owner) return;
  const route = (suffix = "") => `/meetings/${owner.code}${suffix}`;
  if (!owner.id) {
    const rows = (await owner.client.call(route("/state"))).recordings;
    assert(rows.length <= 1, "Unexpected fixture recording");
    owner.id = rows[0]?.id;
    assert(!owner.id || /^[a-f0-9-]{36}$/.test(owner.id), "Invalid fixture recording ID");
  }
  if (owner.id) {
    let failure;
    try {
      // Stop through the application first; exact-job fallback handles a lost API reply.
      await owner.client.call(route(`/recordings/${owner.id}/stop`), {}).catch(() => {});
      for (const job of await ownedEgress(owner, true))
        if (!egressTerminal(job))
          await bounded(egress.stopEgress(job.egressId), "stop fixture recorder").catch(() => {});
      await until("fixture recorder terminal", async () => {
        const jobs = await ownedEgress(owner, true);
        const row = (await owner.client.call(route("/state"))).recordings.find((r) => r.id === owner.id);
        return !!row && ["ready", "failed", "deleted"].includes(row.status) &&
          jobs.length > 0 && jobs.every(egressTerminal) &&
          (!owner.egressId || jobs.some((job) => job.egressId === owner.egressId));
      }, 60_000, 1000);
    } catch (error) { failure = error; }
    try { await owner.client.call(route(`/recordings/${owner.id}/revoke`), {}); }
    catch (error) { failure ??= error; }
    if (failure) throw failure;
  }
  report.webinarRecording.cleanup = { exactEgressTerminal: true, linkRevoked: true,
    encryptedFixtureRetainedForNormalRetention: !!owner.id };
}

async function recordingAudioProgress(webinar) {
  const [stageStats, backstageStats] = await Promise.all([
    webinar.stage.room.getRtcStats(), webinar.backstage.room.getRtcStats(),
  ]);
  return {
    stageBytes: recordingAudio.outboundMediaBytes(stageStats.publisherStats, "audio"),
    backstageBytes: recordingAudio.outboundMediaBytes(backstageStats.publisherStats, "audio"),
    stageSamples: webinar.stage.recordingAudio.snapshot().samples,
    backstageSamples: webinar.backstage.recordingAudio.snapshot().samples,
  };
}
async function recordingCycle(client, code, webinar) {
  const mailpit = env.VALIDATION_MAILPIT_URL || "http://mailpit:8025";
  assert(
    ["mailpit", "localhost", "127.0.0.1", "[::1]"].includes(
      new URL(mailpit).hostname,
    ),
    "Recording validation requires local Mailpit",
  );
  const email = `validation-${runId}@example.test`;
  const path = (suffix = "") => `/meetings/${code}${suffix}`;
  const config = await client.call("/config");
  assert.equal(
    config.recordingAvailable,
    true,
    "Enable recording on the isolated test stack before this optional check",
  );
  const mailText = async (pattern) =>
    until(
      "local Mailpit message",
      async () => {
        const inbox = await fetch(`${mailpit}/api/v1/messages`, {
          signal: requestSignal(8000),
        }).then((r) => r.json());
        for (const message of inbox.messages || []) {
          if (!message.To?.some((to) => to.Address === email)) continue;
          const full = await fetch(
            `${mailpit}/api/v1/message/${encodeURIComponent(message.ID)}`,
            { signal: requestSignal(8000) },
          ).then((r) => r.json());
          const found = pattern.exec(full.Text || "");
          if (found) return found[1];
        }
        return false;
      },
      30_000,
      1000,
    );
  if (!webinar || webinar.prepareOnly) {
  await client.call(path("/recordings"), {}, "POST", 403);
  await client.call(path("/host-email"), { email });
  await client.call(path("/verify-email"), {
    otp: await mailText(/Verification code: (\d{6})/),
  });
  await client.call(path(), { recordingAllowed: true }, "PATCH");
  }
  if (webinar?.prepareOnly) {
    await client.call(path("/recordings"), {}, "POST", 409);
    assert.equal((await client.call(path("/state"))).recordings.length, 0);
    await checkpoint("webinar recording is rejected backstage after normal host verification and opt-in");
    return;
  }
  if (webinar) {
    assert.equal((await client.call(path("/state"))).recordings.length, 0);
    const ownerClient = new Client();
    ownerClient.cookies = new Map(client.cookies);
    recordingOwner = { client: ownerClient, code, stageRoom: webinar.stage.roomName,
      backstageRoom: webinar.backstage.roomName };
    report.webinarRecording = { code, stageRoom: recordingOwner.stageRoom,
      backstageRoom: recordingOwner.backstageRoom, contentVerification: "pending" };
    if (webinarAudio) {
      assert(peers.has(webinar.stage) && peers.has(webinar.backstage) &&
        roomNames.has(webinar.stage.roomName) && roomNames.has(webinar.backstage.roomName) &&
        webinar.stage.roomName !== webinar.backstage.roomName, "Audio markers require owned isolated webinar rooms");
      report.webinarRecording.audio = { enabled: true, synthetic: true, playback: false,
        markers: recordingAudio.recordingAudioMarkers, contentVerification: "pending" };
      webinar.audience.monitor = {
        identity: webinar.stage.id, scan: recordingAudio.scanRecordingAudio(),
      };
      const rtc = { AudioSource, AudioFrame, LocalAudioTrack, TrackPublishOptions, TrackSource };
      for (const role of ["stage", "backstage"]) {
        webinar[role].recordingAudio = await bounded(recordingAudio.publishRecordingAudio(webinar[role].room, role, rtc), "publish recording audio marker", 8000);
        report.safety.audioSources++;
      }
      await until("both synthetic recording audio publishers send RTP", async () => {
        const value = await recordingAudioProgress(webinar);
        return value.stageBytes > 0 && value.backstageBytes > 0 && value.stageSamples >= 4800 && value.backstageSamples >= 4800;
      });
    }
    await save();
  }
  await client.call(path("/recordings"), {});
  const row = (await client.call(path("/state"))).recordings.at(-1);
  assert(/^[a-f0-9-]{36}$/.test(row?.id || ""), "Recording start returned no valid recording state");
  if (webinar) {
    recordingOwner.id = row.id;
    report.webinarRecording.recordingId = row.id;
    await save();
  }
  await checkpoint(
    "optional recording starts only after host email verification and opt-in",
    { recordingId: row.id },
  );
  const recordingState = async (wanted) => {
    const current = (await client.call(path("/state"))).recordings.find(
      (r) => r.id === row.id,
    );
    if (current?.status === "failed")
      throw new Error(`Recorder failed: ${current.error || "unknown"}`);
    return current?.status === wanted;
  };
  await until(
    "EGRESS_ACTIVE reflected by recording status",
    () => recordingState("recording"),
    240_000,
    2000,
  );
  await checkpoint(
    "recorder is active before the thirty-second capture",
  );
  if (webinar) {
    const jobs = await ownedEgress(recordingOwner);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, EgressStatus.EGRESS_ACTIVE);
    recordingOwner.egressId = jobs[0].egressId;
    report.webinarRecording.egressId = jobs[0].egressId;
    let sent = await videoBytes(webinar.backstage);
    let decoded = webinar.audience.decoded.get(webinar.stage.id) ?? 0;
    const before = { backstageBytes: sent, stageFrames: decoded };
    let audioBefore, audioPrevious;
    if (webinarAudio) audioBefore = audioPrevious = await recordingAudioProgress(webinar);
    for (let sample = 0; sample < 15; sample++) {
      await delay(2000);
      checkRun();
      const nextSent = await videoBytes(webinar.backstage);
      const nextDecoded = webinar.audience.decoded.get(webinar.stage.id) ?? 0;
      assert(nextSent > sent && nextDecoded > decoded, "Media stalled during recording");
      assert.equal(webinar.audience.decoded.get(webinar.backstage.id) ?? 0, 0);
      if (webinarAudio) {
        const value = await recordingAudioProgress(webinar);
        assert(value.stageBytes > audioPrevious.stageBytes && value.backstageBytes > audioPrevious.backstageBytes &&
          value.stageSamples > audioPrevious.stageSamples && value.backstageSamples > audioPrevious.backstageSamples,
          "Synthetic audio stalled during recording");
        audioPrevious = value;
      }
      const current = await ownedEgress(recordingOwner);
      assert.equal(current.length, 1);
      assert.equal(current[0].egressId, jobs[0].egressId);
      assert.equal(current[0].status, EgressStatus.EGRESS_ACTIVE);
      sent = nextSent; decoded = nextDecoded;
    }
    if (webinarAudio) {
      const audio = report.webinarRecording.audio, monitor = webinar.audience.monitor;
      audio.sourceProgress = { before: audioBefore, after: audioPrevious, samples: 15, intervalMilliseconds: 2000 };
      audio.audience = { ...monitor.scan.diagnostics(), unexpected: !!monitor.unexpected, failed: !!monitor.failed };
    }
    await checkpoint("actual webinar recorder targets only stage while backstage RTP and stage reception continue", {
      egressId: jobs[0].egressId, samples: 15, intervalMilliseconds: 2000, before,
      after: { backstageBytes: sent, stageFrames: decoded },
    });
  } else await delay(30_000);
  await client.call(path(`/recordings/${row.id}/stop`), {});
  if (webinar && webinarAudio) {
    const stopped = await bounded(Promise.all([webinar.stage.recordingAudio.close(), webinar.backstage.recordingAudio.close()]), "stop synthetic recording audio", 8000);
    assert(stopped.every(Boolean), "Synthetic audio cleanup incomplete");
    await until("synthetic recording audio tracks removed", async () => (await Promise.all([member(webinar.stage), member(webinar.backstage)])).every((peer) => peer && peer.tracks.every((track) => track.type === 1)));
    report.webinarRecording.audio.sourcesStopped = true;
    await save();
  }
  await until(
    "encrypted recording ready",
    () => recordingState("ready"),
    180_000,
    2000,
  );
  const beforeLink = Date.now();
  const link = await client.call(path(`/recordings/${row.id}/link`), {});
  assert(
    link.expiresAt - beforeLink >= 86_390_000 &&
      link.expiresAt - beforeLink <= 86_410_000,
  );
  const downloadUrl = new URL(link.url);
  assert.equal(downloadUrl.pathname, `/download/${code}`);
  assert.equal(downloadUrl.search, "");
  const token = downloadUrl.hash.slice(1);
  assert(token);
  let password = await mailText(/Password: (.+)/);
  const response = await fetch(`${apiOrigin}/api${path("/download")}`, {
    method: "POST",
    signal: requestSignal(90_000),
    headers: {
      Origin: browserOrigin,
      Cookie: client.header(),
      "Content-Type": "application/json",
      "X-Requested-With": "MeetingPlatform",
    },
    body: JSON.stringify({ token, password }),
  });
  assert.equal(response.status, 200);
  assert(
    response.headers.get("content-disposition")?.startsWith("attachment;"),
  );
  let bytes = 0,
    prefix = Buffer.alloc(0);
  const hash = createHash("sha256");
  let artifact;
  if (webinar) {
    const filename = pathForRecordingArtifact();
    artifact = await open(filename, "wx", 0o600);
    recordingOwner.plaintext = filename;
    const info = await artifact.stat();
    recordingOwner.plaintextIdentity = { dev: info.dev, ino: info.ino };
  }
  try {
    for await (const chunk of response.body) {
      checkRun();
      bytes += chunk.length;
      assert(bytes <= 64 * 1024 * 1024, "Recording exceeded fixture download limit");
      hash.update(chunk);
      if (artifact) await artifact.writeFile(chunk);
      if (prefix.length < 64)
        prefix = Buffer.concat([prefix, chunk]).subarray(0, 64);
    }
  } finally { await artifact?.close(); }
  assert(
    bytes > 1024 && prefix.includes(Buffer.from("ftyp")),
    "Download was not a nonempty MP4",
  );
  await client.call(
    path("/download"),
    { token, password: "incorrect-validation-password" },
    "POST",
    403,
  );
  await client.call(path(`/recordings/${row.id}/revoke`), {});
  await client.call(path("/download"), { token, password }, "POST", 403);
  password = "";
  if (webinar) {
    report.webinarRecording.artifact = { name: `webinar-${runId}.mp4`, bytes,
      sha256: hash.copy().digest("hex") };
    await save();
  }
  await client.call(path(), { recordingAllowed: false }, "PATCH");
  await client.call(path("/recordings"), {}, "POST", 403);
  await checkpoint(
    "encrypted recording downloads with emailed password; wrong password, revoked link and recording-off are denied",
    {
      recordingId: row.id,
      plaintextBytes: bytes,
      decryptedSha256: hash.digest("hex"),
      linkLifetimeMilliseconds: link.expiresAt - beforeLink,
      passwordDeliveredToLocalMailpit: true,
    },
  );
}

function pathForRecordingArtifact() {
  return path.join(path.dirname(reportPath), `webinar-${runId}.mp4`);
}

const host = new Client(),
  guest = new Client();
const meetingPassword = `Local-${randomUUID()}`;
let code,
  ended = false,
  endingClient = host;
let stage = "configuration";
const route = (suffix = "") => `/meetings/${code}${suffix}`;
const media = (client) => client.call(route("/media"), {});
const action = (id, value, extra = {}) =>
  host.call(route(`/participants/${id}/action`), { action: value, ...extra });
try {
  const config = await host.call("/config");
  assert.equal(config.mediaAvailable, true);
  assert.equal(
    new URL(config.meetingOrigin).origin,
    new URL(browserOrigin).origin,
  );
  await checkpoint("local application and SFU configuration reachable", {
    edition: config.edition,
  });
  stage = "meeting creation";
  const created = await host.call("/meetings", {
    title: `Silent validation ${runId.slice(0, 8)}`,
    hostName: "Validation host",
    password: meetingPassword,
    mode: "meeting",
    ...(env.CREATION_KEY ? { creationKey: env.CREATION_KEY } : {}),
  });
  code = created.code;
  const hostIdentity = await host.call(route("/host"), {
    token: created.hostToken,
  });
  const hostGrant = await media(host);
  roomNames.add(claims(hostGrant).video.room);
  stage = "lobby";
  const joined = await guest.call(route("/join"), {
    name: "Validation guest",
    password: meetingPassword,
  });
  let id = joined.participantId;
  assert.equal((await guest.call(route("/state"))).me.status, "waiting");
  await guest.call(route("/media"), {}, "POST", 403);
  await checkpoint("lobby blocks media credentials before host admission");
  await action(id, "admit");
  let grant = await media(guest);
  await deniedGateway(guest, grant, "gateway requires session cookie", {
    withCookie: false,
  });
  await deniedGateway(
    host,
    grant,
    "gateway rejects another participant's session cookie",
  );
  await deniedGateway(
    guest,
    grant,
    "gateway rejects a foreign browser origin",
    {
      origin: "https://untrusted.localhost:8443",
      acceptedStatuses: [403, 502], // The gateway closes the foreign-Origin socket; Caddy returns 502.
    },
  );
  let peer = await connect(guest, grant);
  await publish(peer);
  await checkpoint(
    "admitted guest publishes real silent video through gateway",
    { cameraTracks: 1, generatedFrames: peer.frames },
  );

  stage = "screen-share default restriction";
  assert.equal(
    (await guest.call(route("/state"))).me.screenShareAllowed,
    false,
  );
  assert(!claims(grant).video.canPublishSources.includes("screen_share"));
  assert(
    !(await member(peer)).permission.canPublishSources.includes(
      ServerSource.SCREEN_SHARE,
    ),
  );
  await deniedScreenShare(peer);
  assert(
    (await member(peer)).tracks.some(
      (entry) => entry.source === ServerSource.CAMERA,
    ),
  );
  await checkpoint("camera-approved guest cannot publish a screen share", {
    cameraTracks: 1,
    screenShareTracks: 0,
  });

  stage = "meeting lock";
  await host.call(route(), { locked: true }, "PATCH");
  await new Client().call(
    route("/join"),
    { name: "Locked entry", password: meetingPassword },
    "POST",
    403,
  );
  assert((await member(peer))?.tracks.length);
  await checkpoint("lock denies new entry and preserves admitted media");
  await host.call(route(), { locked: false }, "PATCH");

  stage = "microphone restriction";
  await action(id, "block-audio");
  await removed(peer, "microphone restriction disconnects existing publisher");
  await deniedGateway(
    guest,
    grant,
    "old media token rejected after microphone restriction",
  );
  grant = await media(guest);
  assert(!claims(grant).video.canPublishSources.includes("microphone"));
  peer = await connect(guest, grant);
  const videoAllowed = await publish(peer);
  assert(
    !videoAllowed.permission.canPublishSources.includes(
      ServerSource.MICROPHONE,
    ),
  );
  await checkpoint(
    "SFU microphone grant is absent while camera publication remains allowed",
  );

  stage = "video restriction";
  await action(id, "block-video");
  await removed(peer, "video restriction disconnects existing publisher");
  await deniedGateway(
    guest,
    grant,
    "old media token rejected after video restriction",
  );
  grant = await media(guest);
  assert.equal(claims(grant).video.canPublish, false);
  peer = await connect(guest, grant);
  assert.equal((await member(peer)).permission.canPublish, false);
  let rejected = false;
  try {
    await publish(peer);
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true, "SFU accepted a prohibited video track");
  assert.equal((await member(peer)).tracks.length, 0);
  await checkpoint(
    "SFU rejects a real camera publication when audio and video are blocked",
    { cameraTracks: 0 },
  );
  stage = "independent screen-share grant";
  await action(id, "allow-screen-share");
  await removed(peer, "screen-share grant rotates the previous connection");
  await deniedGateway(guest, grant, "pre-share-grant token cannot reconnect");
  grant = await media(guest);
  assert.deepEqual(claims(grant).video.canPublishSources, ["screen_share"]);
  peer = await connect(guest, grant);
  await publish(peer, true);
  const shareState = (await guest.call(route("/state"))).me;
  assert.equal(shareState.videoAllowed, false);
  assert.equal(shareState.audioAllowed, false);
  assert.equal(shareState.screenShareAllowed, true);
  await checkpoint(
    "host-approved screen share publishes RTP with camera and microphone blocked",
    {
      screenShareTracks: 1,
      generatedFrames: peer.frames,
      mediaTransport: peer.transportEvidence,
    },
  );
  await action(id, "block-screen-share");
  await removed(
    peer,
    "screen-share revocation removes the actual SFU publisher",
  );
  await deniedGateway(
    guest,
    grant,
    "revoked screen-share token cannot reconnect",
  );
  grant = await media(guest);
  assert.equal(claims(grant).video.canPublish, false);
  peer = await connect(guest, grant);
  await deniedScreenShare(peer);
  await checkpoint("fresh token cannot restore a revoked screen share");

  await action(id, "allow-video");
  await removed(peer, "restoring video rotates the previous connection");
  grant = await media(guest);
  peer = await connect(guest, grant);
  await publish(peer);

  stage = "breakout movement";
  await guest.call(route("/messages"), { text: "main-only-validation" });
  await host.call(route("/breakouts"), { name: "Validation breakout" });
  const breakoutId = (await host.call(route("/state"))).meeting.breakouts[0].id;
  const mainRoom = peer.roomName;
  await host.call(route("/move"), { participantId: id, breakoutId });
  await removed(peer, "breakout movement removes publisher from main SFU room");
  await deniedGateway(
    guest,
    grant,
    "previous room token rejected after breakout movement",
  );
  grant = await media(guest);
  peer = await connect(guest, grant);
  await publish(peer);
  assert.notEqual(peer.roomName, mainRoom);
  assert(
    !(await guest.call(route("/state"))).messages.some(
      (m) => m.text === "main-only-validation",
    ),
  );
  await guest.call(route("/messages"), { text: "breakout-only-validation" });
  assert(
    !(await host.call(route("/state"))).messages.some(
      (m) => m.text === "breakout-only-validation",
    ),
  );
  await host.call(route("/broadcast"), { text: "broadcast-validation" });
  assert(
    (await guest.call(route("/state"))).messages.some(
      (m) => m.text === "broadcast-validation",
    ),
  );
  await checkpoint(
    "breakout has separate media room, scoped chat and host broadcast",
  );
  await guest.call(route("/return-main"), {});
  await removed(peer, "return to main removes old breakout publisher");
  await deniedGateway(guest, grant, "old breakout token rejected on return");
  grant = await media(guest);
  peer = await connect(guest, grant);
  await publish(peer);
  assert.equal(peer.roomName, mainRoom);
  await host.call(route("/move"), { participantId: id, breakoutId });
  await removed(peer, "second move removes previous main publisher");
  grant = await media(guest);
  peer = await connect(guest, grant);
  await publish(peer);
  await host.call(route("/close-breakouts"), {});
  await removed(peer, "closing breakouts disconnects breakout publishers");
  await deniedGateway(guest, grant, "closed breakout token rejected");
  grant = await media(guest);
  peer = await connect(guest, grant);
  await publish(peer);
  assert.equal(peer.roomName, mainRoom);

  stage = "kick and fresh rejoin";
  await action(id, "kick");
  await removed(peer, "kick removes actual SFU publisher");
  await deniedGateway(
    guest,
    grant,
    "kicked session cannot reconnect with previous token",
  );
  await guest.call(route("/media"), {}, "POST", 403);
  const rejoined = await guest.call(route("/join"), {
    name: "Validation guest rejoined",
    password: meetingPassword,
  });
  assert.notEqual(rejoined.participantId, id);
  id = rejoined.participantId;
  assert.equal((await guest.call(route("/state"))).me.status, "waiting");
  await action(id, "admit");
  grant = await media(guest);
  peer = await connect(guest, grant);
  await publish(peer);
  await checkpoint(
    "regular kick allows same-device fresh lobby entry and readmission",
  );

  stage = "device meeting ban";
  await action(id, "ban", { banDevice: true, banIp: false });
  await removed(peer, "device ban removes actual SFU publisher");
  await deniedGateway(guest, grant, "device-banned session cannot reconnect");
  await guest.call(
    route("/join"),
    { name: "Banned device", password: meetingPassword },
    "POST",
    403,
  );
  const otherDevice = new Client();
  const fresh = await otherDevice.call(route("/join"), {
    name: "Separate device marker",
    password: meetingPassword,
  });
  await action(fresh.participantId, "admit");
  grant = await media(otherDevice);
  peer = await connect(otherDevice, grant);
  await publish(peer);
  await checkpoint(
    "device ban blocks signed device marker but permits a new marker on the same IP",
  );

  stage = "IP meeting ban";
  await action(fresh.participantId, "ban", { banIp: true, banDevice: false });
  await removed(peer, "IP ban removes actual SFU publisher");
  await deniedGateway(otherDevice, grant, "IP-banned session cannot reconnect");
  await new Client().call(
    route("/join"),
    { name: "New device same IP", password: meetingPassword },
    "POST",
    403,
  );
  await checkpoint(
    "IP meeting ban rejects a new device marker from the same address",
  );

  stage = "meeting end";
  const finalHostGrant = await media(host);
  peer = await connect(host, finalHostGrant);
  await publish(peer);
  const hostState = await host.call(route("/state"));
  assert.equal(hostState.me.id, hostIdentity.participantId);
  assert.equal(peer.id, hostState.me.mediaIdentity ?? hostState.me.id);
  if (env.VALIDATION_RECORDING === "true") {
    stage = "optional encrypted recording";
    await recordingCycle(host, code);
    stage = "meeting end";
  }
  await host.call(route("/end"), {});
  ended = true;
  await removed(peer, "ending meeting disconnects actual host publisher");
  await deniedGateway(
    host,
    finalHostGrant,
    "ended meeting rejects previously valid host reconnect",
  );
  await host.call(route("/media"), {}, "POST", 410);
  await new Client().call(
    route("/join"),
    { name: "After end", password: meetingPassword },
    "POST",
    410,
  );
  await checkpoint("ended meeting rejects new entry and media credentials");

  stage = "webinar backstage creation";
  const webinar = await host.call("/meetings", {
    title: `Silent webinar validation ${runId.slice(0, 8)}`,
    hostName: "Validation webinar host",
    password: meetingPassword,
    mode: "webinar",
    ...(env.CREATION_KEY ? { creationKey: env.CREATION_KEY } : {}),
  });
  code = webinar.code;
  ended = false;
  await host.call(route("/host"), { token: webinar.hostToken });
  const viewer = new Client(),
    presenter = new Client();
  const audience = await viewer.call(route("/join"), {
    name: "Validation viewer",
    password: meetingPassword,
  });
  const presenterIdentity = await presenter.call(route("/join"), {
    name: "Validation backstage presenter",
    password: meetingPassword,
  });
  await action(audience.participantId, "admit");
  await action(presenterIdentity.participantId, "admit");
  await action(presenterIdentity.participantId, "promote");
  const backstageState = await host.call(route("/state"));
  assert.equal(
    backstageState.meeting.webinar.phase,
    "backstage",
    "Run this harness against the webinar lifecycle candidate",
  );
  assert.equal((await viewer.call(route("/state"))).me.mediaAllowed, false);
  await viewer.call(route("/media"), {}, "POST", 403);
  const rehearsalHostGrant = await media(host),
    rehearsalPresenterGrant = await media(presenter);
  let webinarHost = await connect(host, rehearsalHostGrant, true);
  let webinarPresenter = await connect(
    presenter,
    rehearsalPresenterGrant,
    true,
  );
  assert.equal(webinarHost.roomName, webinarPresenter.roomName);
  const backstageRoom = webinarHost.roomName;
  await publish(webinarHost);
  await publish(webinarPresenter);
  await decoded(
    webinarHost,
    webinarPresenter,
    "host decodes private rehearsal video",
  );
  await decoded(
    webinarPresenter,
    webinarHost,
    "presenter decodes private rehearsal video",
  );
  await viewer.call(route("/media"), {}, "POST", 403);
  await checkpoint(
    "backstage presenters exchange decoded silent video while audience media stays blocked",
    {
      hostDecodedFrames: webinarHost.decoded.get(webinarPresenter.id),
      presenterDecodedFrames: webinarPresenter.decoded.get(webinarHost.id),
      audienceMediaStatus: 403,
    },
  );

  if (webinarRecording) {
    stage = "webinar recording backstage guard";
    await recordingCycle(host, code, { prepareOnly: true });
  }
  stage = "webinar go live";
  await host.call(route("/webinar/start"), {
    expectedRevision: backstageState.meeting.webinar.revision,
    expectedControlRevision: backstageState.meeting.controlRevision,
  });
  await removed(
    webinarHost,
    "Go live removes the old backstage host publisher",
  );
  await removed(
    webinarPresenter,
    "Go live removes the old backstage presenter publisher",
  );
  await deniedGateway(
    host,
    rehearsalHostGrant,
    "old backstage host token cannot reconnect after Go live",
  );
  await deniedGateway(
    presenter,
    rehearsalPresenterGrant,
    "old backstage presenter token cannot reconnect after Go live",
  );
  const webinarHostGrant = await media(host);
  webinarHost = await connect(host, webinarHostGrant, true);
  await publish(webinarHost, false, webinarRecording ? [32, 64, 224] : undefined);
  let presenterGrant = await media(presenter);
  webinarPresenter = await connect(presenter, presenterGrant, true);
  await publish(webinarPresenter, false, webinarRecording ? [224, 32, 32] : undefined);
  assert.equal(webinarPresenter.roomName, backstageRoom);
  assert.notEqual(webinarHost.roomName, backstageRoom);
  grant = await media(viewer);
  assert.equal(claims(grant).video.canPublish, false);
  peer = await connect(viewer, grant, true);
  assert.equal(peer.roomName, webinarHost.roomName);
  await decoded(peer, webinarHost, "audience decodes live stage host");
  await privateVideoExcluded(
    peer,
    webinarPresenter,
    webinarHost,
    "audience receives live stage frames while backstage RTP remains private",
  );
  if (webinarRecording) {
    stage = "webinar recording stage isolation";
    await recordingCycle(host, code, { stage: webinarHost, backstage: webinarPresenter, audience: peer });
  }
  let viewerPublishRejected = false;
  try {
    await publish(peer);
  } catch {
    viewerPublishRejected = true;
  }
  assert.equal(viewerPublishRejected, true);
  assert.equal((await member(peer)).tracks.length, 0);
  for (const actionName of ["allow-video", "allow-audio"])
    await host.call(
      route(`/participants/${audience.participantId}/action`),
      { action: actionName },
      "POST",
      409,
    );
  await checkpoint(
    "webinar viewer cannot publish camera or bypass presenter role through device controls",
  );

  const movePresenter = async (location) => {
    const current = await host.call(route("/state"));
    await host.call(
      route(`/webinar/participants/${presenterIdentity.participantId}`),
      {
        location,
        expectedRevision: current.meeting.webinar.revision,
        expectedControlRevision: current.meeting.controlRevision,
      },
      "PUT",
    );
  };
  stage = "webinar presenter to stage";
  await movePresenter("stage");
  await removed(
    webinarPresenter,
    "stage transfer removes the actual backstage publisher",
  );
  await deniedGateway(
    presenter,
    presenterGrant,
    "old backstage token cannot reconnect after stage transfer",
  );
  presenterGrant = await media(presenter);
  webinarPresenter = await connect(presenter, presenterGrant, true);
  await publish(webinarPresenter);
  assert.equal(webinarPresenter.roomName, peer.roomName);
  await decoded(
    peer,
    webinarPresenter,
    "audience decodes the explicitly selected presenter",
  );
  await checkpoint(
    "explicit stage transfer delivers decoded presenter frames to the audience",
    {
      audienceDecodedPresenterFrames: peer.decoded.get(webinarPresenter.id),
      mediaTransport: webinarPresenter.transportEvidence,
    },
  );
  const retiredStageIdentity = webinarPresenter.id;
  stage = "webinar presenter back to backstage";
  await movePresenter("backstage");
  await removed(
    webinarPresenter,
    "backstage transfer removes the actual live-stage publisher",
  );
  await deniedGateway(
    presenter,
    presenterGrant,
    "old stage token cannot reconnect after backstage transfer",
  );
  presenterGrant = await media(presenter);
  webinarPresenter = await connect(presenter, presenterGrant, true);
  await publish(webinarPresenter);
  assert.equal(webinarPresenter.roomName, backstageRoom);
  await privateVideoExcluded(
    peer,
    webinarPresenter,
    webinarHost,
    "audience stops decoding the transferred presenter while stage and backstage RTP continue",
    retiredStageIdentity,
  );

  stage = "webinar presenter promotion and demotion";
  await action(audience.participantId, "promote");
  await removed(peer, "presenter promotion rotates the viewer connection");
  await deniedGateway(
    viewer,
    grant,
    "pre-promotion viewer token cannot reconnect",
  );
  grant = await media(viewer);
  peer = await connect(viewer, grant, true);
  await publish(peer);
  assert.equal(
    peer.roomName,
    backstageRoom,
    "Promotion alone must not put a presenter on the live stage",
  );
  await decoded(
    peer,
    webinarPresenter,
    "new presenter decodes only backstage rehearsal",
  );
  assert.equal(peer.room.remoteParticipants.has(webinarHost.id), false);
  await checkpoint(
    "promoted webinar presenter publishes real silent video backstage",
  );
  await action(audience.participantId, "demote");
  await removed(
    peer,
    "demotion removes actual backstage presenter publisher from SFU",
  );
  await deniedGateway(
    viewer,
    grant,
    "demoted presenter token cannot reconnect",
  );
  grant = await media(viewer);
  peer = await connect(viewer, grant, true);
  assert.equal((await member(peer)).permission.canPublish, false);
  assert.equal((await viewer.call(route("/state"))).me.role, "viewer");
  await decoded(peer, webinarHost, "demoted viewer receives stage again");
  await checkpoint(
    "demoted presenter reconnects to stage with SFU publication disabled",
  );
  stage = "webinar end";
  await host.call(route("/end"), {});
  ended = true;
  await removed(peer, "webinar end disconnects the audience connection");
  await removed(webinarHost, "webinar end removes the live-stage publisher");
  await removed(
    webinarPresenter,
    "webinar end removes the private backstage publisher",
  );
  await deniedGateway(viewer, grant, "ended webinar rejects viewer reconnect");
  await deniedGateway(
    presenter,
    presenterGrant,
    "ended webinar rejects backstage presenter reconnect",
  );
  await until(
    "both webinar rooms deleted",
    async () =>
      (await sfu.listRooms([backstageRoom, webinarHost.roomName])).length === 0,
  );
  await checkpoint(
    "ending the broadcast deletes both stage and backstage SFU rooms",
  );
  stage = "host handoff creation";
  const handoffMeeting = await host.call("/meetings", {
    title: `Silent handoff validation ${runId.slice(0, 8)}`,
    hostName: "Validation owner",
    password: meetingPassword,
    mode: "meeting",
    ...(env.CREATION_KEY ? { creationKey: env.CREATION_KEY } : {}),
  });
  code = handoffMeeting.code;
  ended = false;
  await host.call(route("/host"), { token: handoffMeeting.hostToken });
  const ownerGrant = await media(host);
  const ownerPeer = await connect(host, ownerGrant);
  await publish(ownerPeer);
  const successor = new Client();
  const successorIdentity = await successor.call(route("/join"), {
    name: "Validation successor",
    password: meetingPassword,
  });
  await action(successorIdentity.participantId, "admit");
  await host.call(
    route(`/participants/${successorIdentity.participantId}/moderator`),
    { enabled: true },
    "PUT",
  );
  const successorGrant = await media(successor);
  const successorPeer = await connect(successor, successorGrant);
  await publish(successorPeer);
  const beforeHandoff = await host.call(route("/state"));
  const successorState = beforeHandoff.participants.find(
    (p) => p.id === successorIdentity.participantId,
  );
  const successorSid = (await member(successorPeer)).sid;
  endingClient = successor;
  stage = "host handoff media enforcement";
  await host.call(route("/handoff"), {
    participantId: successorIdentity.participantId,
    grantRevision: successorState.moderatorRevision,
    expectedRevision: beforeHandoff.meeting.controlRevision,
    requestId: randomUUID(),
  });
  await removed(ownerPeer, "host handoff removes the original SFU publisher");
  await deniedGateway(
    host,
    ownerGrant,
    "departed owner token cannot reconnect after handoff",
  );
  await host.call(route("/media"), {}, "POST", 403);
  const afterHandoff = await successor.call(route("/state"));
  assert.equal(
    afterHandoff.meeting.controllerId,
    successorIdentity.participantId,
  );
  assert.equal(afterHandoff.meeting.canEnd, true);
  assert.equal(afterHandoff.me.role, "participant");
  assert.equal((await member(successorPeer)).sid, successorSid);
  const bytesBefore = (await successorPeer.room.getRtcStats()).publisherStats
    .filter((entry) => entry.stats.case === "outboundRtp")
    .reduce(
      (sum, entry) => sum + Number(entry.stats.value.sent?.bytesSent || 0),
      0,
    );
  const bytesAfter = await until(
    "co-host video continues after handoff",
    async () => {
      const stats = (await successorPeer.room.getRtcStats()).publisherStats;
      const bytes = stats
        .filter((entry) => entry.stats.case === "outboundRtp")
        .reduce(
          (sum, entry) => sum + Number(entry.stats.value.sent?.bytesSent || 0),
          0,
        );
      return bytes > bytesBefore ? bytes : false;
    },
  );
  await checkpoint(
    "selected co-host keeps the same SFU session and ongoing RTP",
    {
      sameSfuSession: true,
      videoBytesBefore: bytesBefore,
      videoBytesAfter: bytesAfter,
    },
  );
  stage = "delegated meeting end";
  await successor.call(route("/end"), {});
  ended = true;
  await removed(successorPeer, "selected co-host ends the actual media room");
  await deniedGateway(
    successor,
    successorGrant,
    "ended handoff room rejects old co-host token",
  );
  report.result = webinarRecording ? "capture-ready" : "passed";
} catch (error) {
  report.result = "failed";
  report.failure = {
    stage,
    message: String(error.message || error).replace(
      /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
      "[redacted token]",
    ),
  };
  console.error(`FAIL ${stage}: ${report.failure.message}`);
  process.exitCode = 1;
} finally {
  cleaningUp = true;
  try { await cleanupWebinarRecording(); }
  catch (error) {
    report.recordingCleanupFailure = String(error.message || error);
    report.failure ??= { stage: "webinar recording cleanup", message: report.recordingCleanupFailure };
    report.result = "failed";
    process.exitCode = 1;
  }
  for (const peer of peers) await close(peer).catch(() => {});
  if (code && !ended) {
    for (const client of new Set([endingClient, host])) {
      try {
        await client.call(route("/end"), {});
        ended = true;
        break;
      } catch {
        /* Try the run's other owner; report incomplete cleanup below. */
      }
    }
  }
  let roomsRemoved = true;
  for (const name of roomNames) {
    try {
      await sfu.deleteRoom(name);
    } catch (error) {
      if (!/not found|does not exist/i.test(String(error)))
        roomsRemoved = false;
    }
  }
  await dispose();
  report.cleanup = {
    meetingEnded: ended,
    sfuRoomsRemoved: roomsRemoved,
    relayClosed: peers.size === 0,
  };
  if (!ended || !roomsRemoved || peers.size) {
    report.result = "failed";
    process.exitCode = 1;
  }
  if (recordingOwner?.plaintext && report.result !== "capture-ready") {
    try {
      const info = await lstat(recordingOwner.plaintext);
      assert(info.isFile() && !info.isSymbolicLink());
      assert.equal(info.dev, recordingOwner.plaintextIdentity.dev);
      assert.equal(info.ino, recordingOwner.plaintextIdentity.ino);
      await unlink(recordingOwner.plaintext);
    } catch (error) {
      if (error.code !== "ENOENT") {
        report.plaintextCleanupFailed = true;
        report.failure ??= { stage: "plaintext cleanup", message: "Recording plaintext cleanup failed" };
        report.result = "failed";
        process.exitCode = 1;
      }
    }
  }
  report.finishedAt = new Date().toISOString();
  await save();
  console.log(
    `Result: ${report.result}; ${report.checks.length} checks; evidence ${reportPath}`,
  );
}
