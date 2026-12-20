import assert from "node:assert/strict";
import { get } from "node:http";

// These are sampled warnings, not absolute packet counts. Never return raw
// fields from LiveKit logs, which can contain room and participant details.
export function forwardingWarnings(logs) {
  let queueOverflows = 0, bucketMisses = 0, parsed = 0;
  for (const line of logs.split("\n")) {
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof record?.msg !== "string") continue;
    parsed++;
    if (record.msg === "too much ext packets") queueOverflows++;
    if (record.msg === "could not get packet from bucket") bucketMisses++;
  }
  return { parsed, queueOverflows, bucketMisses };
}

export function sample(stats, previous) {
  const used = stats.memory_stats?.usage;
  const cache =
    stats.memory_stats?.stats?.inactive_file ??
    stats.memory_stats?.stats?.total_inactive_file ??
    0;
  const maximum = stats.memory_stats?.limit;
  const consumed = stats.cpu_stats?.cpu_usage?.total_usage;
  const timestamp = Date.parse(stats.read);
  assert.ok(
    [used, cache, maximum, consumed, timestamp].every(Number.isFinite) &&
      maximum > 0 &&
      used >= cache &&
      cache >= 0 &&
      consumed >= 0,
    "Invalid container counters",
  );
  const memory = used - cache;
  // Docker's CLI CPU percentage is a snapshot. Measure total CPU time over
  // this controller's entire interval, including time spent admitting guests.
  const elapsed = previous ? timestamp - previous.timestamp : 0;
  if (previous)
    assert.ok(
      elapsed > 0 && consumed >= previous.consumed,
      "Container clock or CPU counter reset",
    );
  return {
    timestamp,
    consumed,
    memory,
    maximum,
    cpuCores: previous
      ? (consumed - previous.consumed) / (elapsed * 1e6)
      : null,
    throttled: stats.cpu_stats.throttling_data?.throttled_periods,
  };
}

export function counters(socketPath, container) {
  assert.match(container, /^[a-f0-9]{64}$/);
  return new Promise((resolve, reject) => {
    const request = get(
      {
        socketPath,
        path:
          "/v1.44/containers/" +
          container +
          "/stats?stream=false&one-shot=true",
        signal: AbortSignal.timeout(8000),
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          return reject(new Error("Docker counters unavailable"));
        }
        let bytes = 0;
        const input = [];
        response.on("error", reject);
        response.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > 1024 * 1024)
            response.destroy(new Error("Unexpected stats size"));
          else input.push(chunk);
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(input).toString("utf8")));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on("error", reject);
  });
}

export function stopReason(
  row,
  streaks,
  cpuLimits = { runner: 3, livekit: 2 },
) {
  if (row.dataBytes >= 3.5 * 1024 ** 3)
    return "Database volume reached 3.5 GiB";
  const samples = Object.values(row.services);
  if (
    samples.some((s) => s.memory >= s.maximum * 0.8) ||
    samples.reduce((n, s) => n + s.memory, 0) > 4.4 * 1024 ** 3
  )
    return "Memory limit reached";
  for (const [service, cores] of Object.entries(cpuLimits)) {
    streaks[service] =
      row.services[service].cpuCores > cores * 0.95
        ? (streaks[service] ?? 0) + 1
        : 0;
    if (streaks[service] >= 4) return service + " CPU saturation";
  }
  return null;
}
