import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export async function delayUntil(
  deadlineMs,
  { signal, now = () => performance.now(), sleep = delay } = {},
) {
  assert(Number.isFinite(deadlineMs), "Invalid monotonic deadline");
  for (;;) {
    signal?.throwIfAborted();
    const remaining = deadlineMs - now();
    if (remaining <= 0) return;
    // A timer callback can arrive early. Recheck even fractional milliseconds.
    await sleep(Math.ceil(remaining), undefined, { signal });
  }
}

export function streams(snapshot, peers, { relayOnly = false } = {}) {
  const wanted = new Set(
    peers.filter((peer) => peer.publisher).map((peer) => peer.identity),
  );
  assert.equal(snapshot.rows.length, peers.length);
  const byId = new Map(peers.map((peer) => [peer.index, peer])),
    seen = new Set(),
    values = new Map();
  for (const row of snapshot.rows) {
    assert(byId.has(row.id));
    assert(!seen.has(row.id));
    seen.add(row.id);
    assert.equal(row.publisher, byId.get(row.id).publisher);
    if (row.publisher) continue;
    assert.equal(row.streams.length, wanted.size * 2);
    for (const stream of row.streams) {
      assert(wanted.has(stream.source));
      assert(["video", "audio"].includes(stream.kind));
      assert(stream.dtlsConnected);
      assert(
        ["host", "srflx", "prflx", "relay"].includes(stream.localCandidateType),
      );
      assert(["udp", "tcp"].includes(stream.candidateProtocol));
      if (relayOnly)
        assert.equal(
          stream.localCandidateType,
          "relay",
          "received stream did not use a relay candidate",
        );
      for (const field of ["packets", "bytes", "samples", "unusablePacketGaps"])
        assert(Number.isSafeInteger(stream[field]) && stream[field] >= 0);
      assert(stream.packets > 0 && stream.bytes > 0 && stream.samples > 0);
      const key = `${row.id}:${stream.source}:${stream.kind}`;
      assert(!values.has(key));
      values.set(key, stream);
    }
  }
  return values;
}
export function sampleIntervalMs(before, after, minimumMs) {
  const a = before.sampledMicros;
  const b = after.sampledMicros;
  assert(
    Number.isSafeInteger(a) && a >= 0 && Number.isSafeInteger(b) && b > a,
    "Missing or out-of-order media snapshot",
  );
  const elapsed = (b - a) / 1000;
  assert(elapsed >= minimumMs, "Media measurement window was too short");
  return elapsed;
}

// One VP8 frame per video sample, one 20 ms Opus packet per audio sample.
const minimumRate = { video: 15 * 0.9, audio: 50 * 0.9 };

// Report intervals have their own observation times, independent of snapshot
// intervals. Missing, unchanged, or reset reports supply no delivery estimate.
function receiverReportDelta(before, after, beforeMicros, afterMicros) {
  const reports = [before, after].map((stream) => stream?.sfuReceiverReport);
  const valid = (r) =>
    r &&
    Number.isSafeInteger(r.epoch) &&
    r.epoch > 0 &&
    Number.isSafeInteger(r.sampledMicros) &&
    r.sampledMicros >= 0 &&
    Number.isInteger(r.highestSequence) &&
    r.highestSequence >= 0 &&
    r.highestSequence <= 0xffffffff &&
    Number.isInteger(r.cumulativeLost) &&
    r.cumulativeLost >= -0x800000 &&
    r.cumulativeLost <= 0x7fffff;
  if (!reports.every(valid)) return null;
  const [a, b] = reports;
  if (
    !Number.isSafeInteger(beforeMicros) ||
    !Number.isSafeInteger(afterMicros) ||
    a.sampledMicros > beforeMicros ||
    b.sampledMicros <= beforeMicros ||
    b.sampledMicros > afterMicros
  )
    return null;
  const elapsedMicros = b.sampledMicros - a.sampledMicros;
  const expectedPackets = (b.highestSequence - a.highestSequence) >>> 0;
  if (
    a.epoch !== b.epoch ||
    elapsedMicros <= 0 ||
    expectedPackets === 0 ||
    expectedPackets >= 0x80000000
  )
    return null;
  const lostPackets = b.cumulativeLost - a.cumulativeLost;
  // Cumulative loss can decrease when late/duplicate packets arrive. A jump
  // exceeding the report sequence interval is not interpretable as delivery.
  if (Math.abs(lostPackets) > expectedPackets) return null;
  const receivedPackets = expectedPackets - lostPackets;
  return {
    elapsedMs: elapsedMicros / 1000,
    expectedPackets,
    lostPackets,
    receivedPackets,
    receivedPacketsPerSec: (receivedPackets * 1e6) / elapsedMicros,
  };
}

export function progress(before, after, peers, options) {
  const a = streams(before, peers, options),
    b = streams(after, peers, options);
  const elapsed = options?.elapsedMs;
  if (elapsed !== undefined) assert(Number.isFinite(elapsed) && elapsed > 0);
  assert.equal(a.size, b.size);
  const totals = {
    streams: a.size,
    packets: 0,
    bytes: 0,
    samples: 0,
    unusablePacketGaps: 0,
    minimumPackets: Infinity,
    minimumBytes: Infinity,
    minimumSamples: Infinity,
  };
  for (const [key, start] of a) {
    const end = b.get(key);
    assert(end);
    for (const field of ["packets", "bytes", "samples"]) {
      const value = end[field] - start[field];
      assert(value > 0, `stalled ${field}`);
      totals[field] += value;
      const min = `minimum${field[0].toUpperCase()}${field.slice(1)}`;
      totals[min] = Math.min(totals[min], value);
    }
    if (elapsed !== undefined) {
      const rate = (1000 * (end.samples - start.samples)) / elapsed;
      const field =
        start.kind === "video" ? "minVideoFps" : "minAudioSamplesPerSec";
      totals[field] = Math.min(totals[field] ?? Infinity, rate);
      assert(
        rate >= minimumRate[start.kind],
        `${start.kind} below 90% of the source rate (${rate.toFixed(2)}/s)`,
      );
    }
    assert(end.unusablePacketGaps >= start.unusablePacketGaps);
    totals.unusablePacketGaps +=
      end.unusablePacketGaps - start.unusablePacketGaps;
  }
  return totals;
}
// Failure evidence contains fixture indices and numeric counters only. Source
// agreement is receiver evidence, not proof of a sender or SFU fault.
export function progressDiagnostics(before, after, peers, options) {
  const a = streams(before, peers, options),
    b = streams(after, peers, options),
    elapsedMs = options?.elapsedMs;
  assert(Number.isFinite(elapsedMs) && elapsedMs > 0);
  const sourceIndices = new Map(
    peers.filter((p) => p.publisher).map((p) => [p.identity, p.index]),
  );
  for (const peer of peers)
    assert(Number.isSafeInteger(peer.index) && peer.index >= 0);
  const rows = [];
  for (const peer of before.rows) {
    if (peer.publisher) continue;
    for (const stream of peer.streams) {
      const key = `${peer.id}:${stream.source}:${stream.kind}`;
      const start = a.get(key),
        end = b.get(key);
      assert(start && end);
      const row = {
        subscriber: peer.id,
        source: sourceIndices.get(stream.source),
        kind: stream.kind,
      };
      for (const field of [
        "samples",
        "packets",
        "bytes",
        "unusablePacketGaps",
      ]) {
        row[field] = end[field] - start[field];
        assert(row[field] >= 0);
      }
      row.samplesPerSec = (1000 * row.samples) / elapsedMs;
      row.belowMinimum = row.samplesPerSec < minimumRate[row.kind];
      rows.push(row);
    }
  }
  const distribution = (values) => {
    const rates = values.map((v) => v.samplesPerSec).sort((x, y) => x - y);
    const quantile = (fraction) =>
      rates[Math.floor((rates.length - 1) * fraction)];
    return {
      streams: values.length,
      belowMinimum: values.filter((v) => v.belowMinimum).length,
      unusablePacketGaps: values.reduce(
        (sum, v) => sum + v.unusablePacketGaps,
        0,
      ),
      ...(rates.length
        ? {
            min: rates[0],
            p10: quantile(0.1),
            median: quantile(0.5),
            p90: quantile(0.9),
            max: rates.at(-1),
          }
        : {}),
    };
  };
  const kinds = {};
  for (const kind of ["audio", "video"]) {
    const values = rows.filter((row) => row.kind === kind);
    const sources = [...sourceIndices.values()]
      .map((source) => {
        const providedStreams = [before, after].map((snapshot) =>
          snapshot.rows
            .find((row) => row.id === source)
            ?.providedStreams?.find((stream) => stream.kind === kind),
        );
        const provided = providedStreams.map((stream) => stream?.samples);
        const validProvided =
          provided.every((n) => Number.isSafeInteger(n) && n >= 0) &&
          provided[1] >= provided[0];
        const samples = validProvided ? provided[1] - provided[0] : undefined;
        return {
          source,
          ...distribution(values.filter((row) => row.source === source)),
          provided: validProvided
            ? { samples, samplesPerSec: (1000 * samples) / elapsedMs }
            : null,
          sfuDelivery: receiverReportDelta(
            ...providedStreams,
            before.sampledMicros,
            after.sampledMicros,
          ),
        };
      })
      .sort(
        (x, y) =>
          y.belowMinimum - x.belowMinimum ||
          (x.min ?? Infinity) - (y.min ?? Infinity) ||
          x.source - y.source,
      );
    kinds[kind] = {
      minimumSamplesPerSec: minimumRate[kind],
      ...distribution(values),
      worst: values
        .sort(
          (x, y) =>
            x.samplesPerSec - y.samplesPerSec ||
            x.subscriber - y.subscriber ||
            x.source - y.source,
        )
        .slice(0, 8),
      sources: sources.slice(0, 16),
      omittedSources: Math.max(0, sources.length - 16),
    };
  }
  const counts = new Map();
  for (const { subscriber, belowMinimum } of rows) {
    const receiver = counts.get(subscriber) ?? {
      subscriber,
      streams: 0,
      belowMinimum: 0,
    };
    receiver.streams++;
    if (belowMinimum) receiver.belowMinimum++;
    counts.set(subscriber, receiver);
  }
  const receivers = [...counts.values()].sort(
    (x, y) => y.belowMinimum - x.belowMinimum || x.subscriber - y.subscriber,
  );
  return {
    elapsedMs,
    evidence: "SDK provider requests do not prove RTP transmission",
    kinds,
    receivers: receivers.slice(0, 8),
    omittedReceivers: Math.max(0, receivers.length - 8),
  };
}

export function projectedMemory(baseline, current, peers, target) {
  assert(peers > 0 && target >= peers);
  return baseline + Math.max(512 * 1024, (current - baseline) / peers) * target;
}
export function validateTURNConfiguration(servers, expectedURL) {
  const match = /^turns:([a-z0-9.-]+):443\?transport=tcp$/.exec(
    expectedURL ?? "",
  );
  assert(
    match &&
      (match[1].endsWith(".fixture.test") ||
        match[1].endsWith(".localhost") ||
        ["localhost", "livekit", "turn"].includes(match[1])),
    "a local turns:443/tcp endpoint is required",
  );
  assert(Array.isArray(servers) && [1, 2].includes(servers.length));
  if (servers.length === 2) {
    // STUN cannot relay traffic. Only the isolated loopback placeholder is allowed.
    assert.deepEqual(servers[1].urls, ["stun:127.0.0.1:3478"]);
  }
  assert(
    Array.isArray(servers[0].urls) &&
      servers[0].urls.length === 1 &&
      servers[0].urls[0] === expectedURL,
    "unexpected STUN, TURN transport or port",
  );
}
export function parseCgroupCPU(stat, maximum) {
  const values = Object.fromEntries(
    stat
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/)),
  );
  const result = {
    cpuMicros: Number(values.usage_usec),
    nrThrottled: Number(values.nr_throttled),
    throttledMicros: Number(values.throttled_usec),
  };
  for (const value of Object.values(result))
    assert(
      Number.isSafeInteger(value) && value >= 0,
      "invalid cgroup CPU counter",
    );
  const [quota, period] = maximum.trim().split(/\s+/);
  assert(quota !== "max", "a bounded cgroup CPU quota is required");
  result.quotaMicros = Number(quota);
  result.periodMicros = Number(period);
  assert(
    Number.isSafeInteger(result.quotaMicros) &&
      result.quotaMicros > 0 &&
      Number.isSafeInteger(result.periodMicros) &&
      result.periodMicros > 0,
    "invalid cgroup CPU quota",
  );
  result.quotaCores = result.quotaMicros / result.periodMicros;
  return result;
}
export function cpuDelta(before, after) {
  const wallMicros = after.wallMicros - before.wallMicros,
    cpuMicros = after.cpuMicros - before.cpuMicros;
  assert(
    Number.isFinite(wallMicros) &&
      wallMicros > 0 &&
      Number.isFinite(cpuMicros) &&
      cpuMicros >= 0,
    "CPU counters regressed",
  );
  const value = { wallMicros, cpuMicros, cpuCores: cpuMicros / wallMicros };
  for (const name of ["nrThrottled", "throttledMicros"])
    if (name in before || name in after) {
      assert(
        Number.isSafeInteger(before[name]) &&
          Number.isSafeInteger(after[name]) &&
          after[name] >= before[name],
      );
      value[name] = after[name] - before[name];
    }
  return value;
}
export function checkRoomState(state, id, total, audience) {
  assert(
    state?.me?.id === id && state.me.status === "admitted",
    "Incorrect participant session",
  );
  assert(state.meeting?.attendeeCount === total, "Incorrect attendee count");
  if (audience) {
    assert(state.me.role === "viewer", "Incorrect audience role");
    assert(
      Array.isArray(state.participants) &&
        state.participants.every(
          (member) => member.id === id || member.role !== "viewer",
        ),
      "Another viewer appeared in a private roster",
    );
  }
}
export const admissionGapMs = (profile, index) =>
  profile === "webinar" && index > 250 ? 250 : 0;

// Teardown owns every relay created by the cohort, including a sibling that
// finished opening a local socket just as another admission failed.
export async function admitBatch(indices, admit, controller) {
  await Promise.allSettled(
    indices.map(async (index) => {
      try {
        controller.signal.throwIfAborted();
        await admit(index);
      } catch (error) {
        controller.abort(error);
      }
    }),
  );
  controller.signal.throwIfAborted();
}

export function verifyMediaStopped(before, after, peers) {
  for (const sample of [before, after]) {
    assert.equal(sample.type, "drain");
    assert.equal(sample.peers, peers);
    assert(Number.isSafeInteger(sample.received) && sample.received > 0);
  }
  const quietMs = sampleIntervalMs(before, after, 1000);
  assert.equal(
    after.received,
    before.received,
    "Media continued after host end",
  );
  return quietMs;
}

export function hostEndComplete(meeting, signalingIdle) {
  assert.equal(meeting.ended, true, "Meeting stayed active after host end");
  assert.equal(meeting.locked, true, "Meeting was not locked after host end");
  assert.equal(typeof meeting.cleanupPending, "boolean");
  return !meeting.cleanupPending && signalingIdle;
}

export function verifyWorkerStop(message, stopId) {
  assert(
    Number.isSafeInteger(stopId) &&
      stopId > 0 &&
      message.id === stopId &&
      message.type === "finished" &&
      message.clean === true,
    "worker exited without completing the requested stop",
  );
}
export function burstPauseMs(meanCores, quotaCores) {
  assert(
    Number.isFinite(meanCores) &&
      meanCores >= 0 &&
      Number.isFinite(quotaCores) &&
      quotaCores > 0,
  );
  return meanCores >= quotaCores * 0.85 ? 1000 : 0;
}
