import test from "node:test";
import assert from "node:assert/strict";
import {
  streams,
  progress,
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

test("post-end silence requires stable packet counts across all peers for a full second", () => {
  const first = {
    type: "drain",
    peers: 100,
    received: 19000,
    sampledMicros: 1,
  };
  const last = { ...first, sampledMicros: 1000001 };
  assert.equal(verifyMediaStopped(first, last, 100), 1000);
  for (const invalid of [
    { peers: 99 },
    { type: "snapshot" },
    { received: 0 },
    { received: 19001 },
    { received: 18999 },
    { sampledMicros: 1000000 },
    { sampledMicros: 999999 },
  ])
    assert.throws(() =>
      verifyMediaStopped(first, { ...last, ...invalid }, 100),
    );
});

test("host end needs a locked room, completed cleanup and idle signaling", () => {
  const ended = { ended: true, locked: true, cleanupPending: false };
  assert.equal(hostEndComplete(ended, true), true);
  assert.equal(
    hostEndComplete({ ...ended, cleanupPending: true }, true),
    false,
  );
  assert.equal(hostEndComplete(ended, false), false);
  for (const invalid of [
    { ended: false },
    { locked: false },
    { cleanupPending: undefined },
  ])
    assert.throws(() => hostEndComplete({ ...ended, ...invalid }, true));
});

test("failed admission aborts its siblings and waits for late relays before teardown", async () => {
  const controller = new AbortController();
  const failure = new Error("admission failed");
  const opened = [],
    closed = [];
  const work = admitBatch(
    [0, 1, 2, 3],
    async (index) => {
      await Promise.resolve();
      if (index === 0) throw failure;
      await new Promise((resolve) =>
        controller.signal.addEventListener("abort", resolve, { once: true }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      opened.push(index);
      controller.signal.throwIfAborted();
    },
    controller,
  );
  await assert.rejects(work, (error) => error === failure);
  closed.push(...opened);
  assert.deepEqual(closed, [1, 2, 3]);
  await assert.rejects(
    admitBatch([4], async () => opened.push(4), controller),
    /admission failed/,
  );
  assert.deepEqual(opened, closed);
});

test("a worker cannot prove host disconnection by exiting on its own", () => {
  const stopped = { type: "finished", id: 2030, clean: true };
  verifyWorkerStop(stopped, 2030);
  for (const id of [undefined, 0, 2029])
    assert.throws(() => verifyWorkerStop(stopped, id), /requested stop/);
  for (const invalid of [
    { id: undefined },
    { clean: false },
    { type: "expect-end" },
  ])
    assert.throws(
      () => verifyWorkerStop({ ...stopped, ...invalid }, 2030),
      /requested stop/,
    );
});
test("state polling checks who is signed in and rejects exposed webinar viewers", () => {
  const me = { id: "a", status: "admitted", role: "viewer" };
  const state = {
    me,
    meeting: { attendeeCount: 3 },
    participants: [me, { id: "h", role: "host" }],
  };
  checkRoomState(state, "a", 3, true);
  assert.throws(() => checkRoomState(state, "b", 3, true), /session/);
  assert.throws(() => checkRoomState(state, "a", 4, true), /count/);
  state.participants.push({ ...me, id: "b" });
  assert.throws(() => checkRoomState(state, "a", 3, true), /viewer/);
  assert.throws(
    () =>
      checkRoomState(
        { ...state, me: { ...me, status: "kicked" } },
        "a",
        3,
        true,
      ),
    /session/,
  );
});

const peers = [
  { index: 0, publisher: true, identity: "publisher" },
  { index: 1, publisher: false, identity: "subscriber" },
];
const snapshot = (n) => ({
  rows: [
    { id: 0, publisher: true, streams: [] },
    {
      id: 1,
      publisher: false,
      streams: ["audio", "video"].map((kind) => ({
        kind,
        source: "publisher",
        packets: n * 10,
        bytes: n * 1000,
        samples: n * 5,
        unusablePacketGaps: n,
        dtlsConnected: true,
        localCandidateType: "host",
        candidateProtocol: "udp",
      })),
    },
  ],
});
test("SFU delivery evidence uses report intervals and rejects missing, stale, reset reports", () => {
  const before = snapshot(1),
    after = snapshot(2);
  before.sampledMicros = 2_000_000;
  after.sampledMicros = 12_000_000;
  const first = {
    epoch: 1,
    sampledMicros: 1_000_000,
    highestSequence: 0xfffffff0,
    cumulativeLost: -1,
  };
  const last = {
    epoch: 1,
    sampledMicros: 11_000_000,
    highestSequence: 0x10,
    cumulativeLost: 2,
  };
  const attach = (snapshot, report) => {
    snapshot.rows[0].providedStreams = [
      { kind: "audio", samples: 50, sfuReceiverReport: report },
    ];
  };
  attach(before, first);
  attach(after, last);
  const delivery = () =>
    progressDiagnostics(before, after, peers, { elapsedMs: 10000 }).kinds.audio
      .sources[0].sfuDelivery;
  assert.deepEqual(delivery(), {
    elapsedMs: 10000,
    expectedPackets: 32,
    lostPackets: 3,
    receivedPackets: 29,
    receivedPacketsPerSec: 2.9,
  });
  for (const report of [
    null,
    first,
    { ...last, epoch: 2 },
    { ...last, sampledMicros: 1_500_000 },
    { ...last, highestSequence: 0xffffffef },
    { ...last, cumulativeLost: 0x7fffff },
    { ...last, sampledMicros: 13_000_000 },
  ]) {
    attach(after, report);
    assert.equal(delivery(), null);
  }
  attach(after, { ...last, cumulativeLost: -2 });
  assert.equal(delivery().receivedPackets, 33);
  assert(!JSON.stringify(delivery()).includes("publisher"));
});

test("both halves require actual per-source packet, byte and complete-sample progress", () => {
  for (const [a, b] of [
    [1, 2],
    [2, 3],
  ])
    assert.deepEqual(progress(snapshot(a), snapshot(b), peers), {
      streams: 2,
      packets: 20,
      bytes: 2000,
      samples: 10,
      unusablePacketGaps: 2,
      minimumPackets: 10,
      minimumBytes: 1000,
      minimumSamples: 5,
    });
  for (const field of ["packets", "bytes", "samples"]) {
    const value = snapshot(2);
    value.rows[1].streams[0][field] = snapshot(1).rows[1].streams[0][field];
    assert.throws(() => progress(snapshot(1), value, peers), /stalled/);
  }
});
test("one degraded stream fails the window even when all counters increase", () => {
  const check = (audio, video, elapsedMs = 10000) => {
    const after = snapshot(1001);
    after.rows[1].streams[0].samples = 5 + audio;
    after.rows[1].streams[1].samples = 5 + video;
    return progress(snapshot(1), after, peers, { elapsedMs });
  };
  assert.equal(check(450, 135).minVideoFps, 13.5);
  assert.equal(check(500, 150).minAudioSamplesPerSec, 50);
  assert.throws(() => check(449, 150), /audio below/);
  assert.throws(() => check(500, 134), /video below/);
  assert.throws(() => check(500, 150, 12000), /below/);
  assert.throws(() => check(500, 150, 0));
});
test("failure diagnostics distinguish shared source degradation from one receiver and omit identities", () => {
  const fixturePeers = [
    ...peers,
    { index: 2, publisher: true, identity: "other-private-source" },
    { index: 3, publisher: false, identity: "other-private-subscriber" },
  ];
  const make = (last) => ({
    rows: fixturePeers.map((peer) => ({
      id: peer.index,
      publisher: peer.publisher,
      privateToken: "must-never-appear",
      ...(peer.publisher
        ? {
            providedStreams: ["audio", "video"].map((kind) => ({
              kind,
              samples:
                10 +
                (last
                  ? kind === "audio"
                    ? peer.index === 0
                      ? 400
                      : 500
                    : 150
                  : 0),
            })),
          }
        : {}),
      streams: peer.publisher
        ? []
        : fixturePeers
            .filter((p) => p.publisher)
            .flatMap((source) =>
              ["audio", "video"].map((kind) => ({
                ...snapshot(1).rows[1].streams[0],
                source: source.identity,
                kind,
                samples:
                  10 +
                  (last
                    ? kind === "video"
                      ? 150
                      : source.index === 0
                        ? 400
                        : peer.index === 3
                          ? 440
                          : 500
                    : 0),
                packets: last ? 1000 : 10,
                bytes: last ? 10000 : 10,
                unusablePacketGaps:
                  last && peer.index === 3 && source.index === 2 ? 2 : 0,
              })),
            ),
    })),
  });
  const before = make(false),
    after = make(true);
  assert.throws(
    () => progress(before, after, fixturePeers, { elapsedMs: 10000 }),
    /audio below/,
  );
  const result = progressDiagnostics(before, after, fixturePeers, {
    elapsedMs: 10000,
  });
  assert.equal(result.kinds.audio.streams, 4);
  assert.equal(result.kinds.audio.belowMinimum, 3);
  assert.equal(result.kinds.audio.min, 40);
  assert.equal(result.kinds.audio.max, 50);
  assert.equal(result.kinds.audio.sources[0].belowMinimum, 2);
  assert.equal(result.kinds.audio.sources[0].provided.samplesPerSec, 40);
  assert.equal(result.kinds.audio.sources[1].belowMinimum, 1);
  assert.equal(result.kinds.audio.sources[1].provided.samplesPerSec, 50);
  assert.equal(result.kinds.audio.worst[0].subscriber, 1);
  assert.equal(result.kinds.audio.unusablePacketGaps, 2);
  assert.equal(result.kinds.video.belowMinimum, 0);
  assert.equal(result.receivers[0].subscriber, 3);
  assert.equal(result.receivers[0].belowMinimum, 2);
  const encoded = JSON.stringify(result);
  for (const secret of [
    "publisher",
    "other-private-source",
    "other-private-subscriber",
    "must-never-appear",
    "privateToken",
  ])
    assert(!encoded.includes(secret));
  assert.match(result.evidence, /do not prove RTP/);
  delete before.rows[0].providedStreams;
  assert.equal(
    progressDiagnostics(before, after, fixturePeers, { elapsedMs: 10000 }).kinds
      .audio.sources[0].provided,
    null,
  );
});

test("failure diagnostics bound retained rows and reject malformed counter evidence", () => {
  const fixturePeers = [
    peers[0],
    ...Array.from({ length: 25 }, (_, n) => ({
      index: n + 1,
      publisher: false,
      identity: `private-${n}`,
    })),
  ];
  const make = (n) => ({
    rows: [
      snapshot(n).rows[0],
      ...fixturePeers
        .slice(1)
        .map((p) => ({ ...structuredClone(snapshot(n).rows[1]), id: p.index })),
    ],
  });
  const before = make(1),
    after = make(101);
  const result = progressDiagnostics(before, after, fixturePeers, {
    elapsedMs: 10000,
  });
  assert.equal(result.kinds.audio.worst.length, 8);
  assert.equal(result.receivers.length, 8);
  assert.equal(result.omittedReceivers, 17);
  assert.equal(result.kinds.audio.sources[0].provided, null);
  assert.throws(() =>
    progressDiagnostics(before, after, fixturePeers, { elapsedMs: 0 }),
  );
  after.rows[1].streams[0].samples = 1;
  assert.throws(() =>
    progressDiagnostics(before, after, fixturePeers, { elapsedMs: 10000 }),
  );
});

test("failure diagnostics retain at most sixteen source groups", () => {
  const publishers = Array.from({ length: 17 }, (_, index) => ({
    index,
    publisher: true,
    identity: `private-source-${index}`,
  }));
  const fixturePeers = [
    ...publishers,
    { index: 17, publisher: false, identity: "private-receiver" },
  ];
  const make = (n) => ({
    rows: [
      ...publishers.map((peer) => ({
        id: peer.index,
        publisher: true,
        streams: [],
      })),
      {
        id: 17,
        publisher: false,
        streams: publishers.flatMap((peer) =>
          snapshot(n).rows[1].streams.map((stream) => ({
            ...stream,
            source: peer.identity,
          })),
        ),
      },
    ],
  });
  const result = progressDiagnostics(make(1), make(101), fixturePeers, {
    elapsedMs: 10000,
  });
  assert.equal(result.kinds.audio.sources.length, 16);
  assert.equal(result.kinds.audio.omittedSources, 1);
  assert.equal(result.kinds.audio.streams, 17);
  assert(!JSON.stringify(result).includes("private-"));
});
test("connection counts, foreign sources, missing DTLS and duplicate/missing peers cannot pass", () => {
  for (const mutate of [
    (v) => {
      v.rows[1].streams = [];
    },
    (v) => {
      v.rows[1].streams[0].source = "foreign";
    },
    (v) => {
      v.rows[1].streams[0].dtlsConnected = false;
    },
    (v) => {
      v.rows[1].id = 0;
    },
    (v) => {
      v.rows.pop();
    },
    (v) => {
      v.rows[1].streams[0].packets = Infinity;
    },
  ]) {
    const value = snapshot(1);
    mutate(value);
    assert.throws(() => streams(value, peers));
  }
});
test("resource projection retains a conservative floor and measured per-peer slope", () => {
  assert.equal(projectedMemory(100, 200, 10, 20), 100 + 512 * 1024 * 20);
  assert.equal(projectedMemory(1000000, 11000000, 10, 20), 21000000);
});

test("TURN-only measurements require a live relay candidate on every received stream", () => {
  const value = snapshot(1);
  assert.throws(
    () => streams(value, peers, { relayOnly: true }),
    /relay candidate/,
  );
  for (const track of value.rows[1].streams) track.localCandidateType = "relay";
  assert.equal(streams(value, peers, { relayOnly: true }).size, 2);
  value.rows[1].streams[1].localCandidateType = "host";
  assert.throws(() => streams(value, peers, { relayOnly: true }));
});
test("TLS TURN advertisement rejects plaintext, fallback STUN, foreign endpoints and credentials in URLs", () => {
  const endpoint = "turns:turn.fixture.test:443?transport=tcp";
  validateTURNConfiguration([{ urls: [endpoint] }], endpoint);
  validateTURNConfiguration(
    [{ urls: [endpoint] }, { urls: ["stun:127.0.0.1:3478"] }],
    endpoint,
  );
  for (const servers of [
    [],
    [{ urls: [endpoint] }, { urls: ["stun:example.test:3478"] }],
    [{ urls: [endpoint, "stun:example.test:3478"] }],
    [{ urls: ["turn:turn.fixture.test:3478?transport=udp"] }],
    [{ urls: [endpoint] }, { urls: [endpoint] }],
  ])
    assert.throws(() => validateTURNConfiguration(servers, endpoint));
  for (const endpoint of [
    "turns:public.example:443?transport=tcp",
    "turns:user:secret@turn.fixture.test:443?transport=tcp",
    "turns:turn.fixture.test:5349?transport=tcp",
  ])
    assert.throws(() =>
      validateTURNConfiguration([{ urls: [endpoint] }], endpoint),
    );
});
test("CPU measurements use process/cgroup microseconds over wall time without online-CPU multiplication", () => {
  const parsed = parseCgroupCPU(
    "usage_usec 500000\nnr_throttled 2\nthrottled_usec 10000\n",
    "300000 100000",
  );
  assert.equal(parsed.quotaCores, 3);
  assert.deepEqual(
    cpuDelta(
      {
        wallMicros: 1000000,
        cpuMicros: 1000000,
        nrThrottled: 1,
        throttledMicros: 100,
      },
      {
        wallMicros: 2000000,
        cpuMicros: 3000000,
        nrThrottled: 4,
        throttledMicros: 200,
      },
    ),
    {
      wallMicros: 1000000,
      cpuMicros: 2000000,
      cpuCores: 2,
      nrThrottled: 3,
      throttledMicros: 100,
    },
  );
  for (const text of [
    "usage_usec -1\nnr_throttled 0\nthrottled_usec 0",
    "usage_usec 1",
  ])
    assert.throws(() => parseCgroupCPU(text, "300000 100000"));
  assert.throws(() =>
    parseCgroupCPU(
      "usage_usec 1\nnr_throttled 0\nthrottled_usec 0",
      "max 100000",
    ),
  );
  assert.throws(() =>
    cpuDelta({ wallMicros: 2, cpuMicros: 3 }, { wallMicros: 1, cpuMicros: 5 }),
  );
});
test("large admissions are paced and high measured CPU adds a bounded burst pause", () => {
  assert.equal(admissionGapMs("webinar", 250), 0);
  assert.equal(admissionGapMs("webinar", 251), 250);
  assert.equal(admissionGapMs("turn-tls", 2), 0);
  assert.equal(burstPauseMs(2.54, 3), 0);
  assert.equal(burstPauseMs(2.55, 3), 1000);
  assert.equal(burstPauseMs(3, 3), 1000);
});

test("media windows use the worker clock and reject short or stale measurements", () => {
  const first = { sampledMicros: 40000 };
  const next = { sampledMicros: 15040200 };
  assert.equal(sampleIntervalMs(first, next, 15000), 15000.2);
  assert.throws(() => sampleIntervalMs(first, next, 15001), /too short/);
  assert.throws(() => sampleIntervalMs(next, first, 5000), /out-of-order/);
  assert.throws(() => sampleIntervalMs(first, first, 5000), /out-of-order/);
  assert.throws(() => sampleIntervalMs(first, {}, 5000), /Missing/);
  assert.equal(
    sampleIntervalMs(first, { sampledMicros: 15040000 }, 15000),
    15000,
  );
  assert.throws(
    () => sampleIntervalMs(first, { sampledMicros: 15039999 }, 15000),
    /too short/,
  );
});

test("observation and drain deadlines recheck early callbacks through the final fractional millisecond", async () => {
  for (const windowMs of [5000, 15000, 1000]) {
    let current = 0.125;
    const before = { sampledMicros: current * 1000 };
    const waits = [];
    await delayUntil(current + windowMs, {
      now: () => current,
      sleep: async (ms) => {
        waits.push(ms);
        current += ms - 0.75;
      },
    });
    assert.deepEqual(waits, [windowMs, 1, 1, 1]);
    assert.equal(
      sampleIntervalMs(before, { sampledMicros: current * 1000 }, windowMs),
      windowMs,
    );
  }
});

test("a deadline does not add another delay when work or a timer has already passed it", async () => {
  const waits = [];
  let current = 20.125;
  const options = {
    now: () => current,
    sleep: async (ms) => {
      waits.push(ms);
      current += ms + 10;
    },
  };
  await delayUntil(20, options);
  assert.deepEqual(waits, []);
  await delayUntil(20.25, options);
  assert.deepEqual(waits, [1]);
  assert.equal(current, 31.125);
});

test("deadline cancellation is checked before waiting and after an early callback", async () => {
  const failure = new Error("measurement cancelled");
  const alreadyAborted = new AbortController();
  alreadyAborted.abort(failure);
  await assert.rejects(
    delayUntil(0, {
      signal: alreadyAborted.signal,
      now: () => 1,
      sleep: () => assert.fail("cancelled deadline must not sleep"),
    }),
    (error) => error === failure,
  );
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    delayUntil(1, {
      signal: controller.signal,
      now: () => 0.125,
      sleep: async (ms, value, { signal }) => {
        assert.equal(signal, controller.signal);
        assert.equal(ms, 1);
        calls++;
        controller.abort(failure);
      },
    }),
    (error) => error === failure,
  );
  assert.equal(calls, 1);
});
