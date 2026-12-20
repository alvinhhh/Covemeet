import assert from "node:assert/strict";
import test from "node:test";
import { counters, forwardingWarnings, sample, stopReason } from "./resources.mjs";

test("capacity reports only count matching LiveKit warnings", () => {
  const lines = [
    "incomplete",
    "null",
    '{"msg":"too much ext packets","count":73,"room":"private"}',
    '{"msg":"could not get packet from bucket","participant":"private"}',
    '{"msg":"unrelated","details":"could not get packet from bucket"}',
  ];
  assert.deepEqual(forwardingWarnings(lines.join("\n")), {
    parsed: 3, queueOverflows: 1, bucketMisses: 1,
  });
  assert.deepEqual(forwardingWarnings(""), {
    parsed: 0, queueOverflows: 0, bucketMisses: 0,
  });
});

test("capacity measurements use wall time and exclude reclaimable files", () => {
  const stats = {
    read: "2026-01-01T00:00:00.000Z",
    cpu_stats: { cpu_usage: { total_usage: 2e9 } },
    memory_stats: { usage: 90, limit: 100, stats: { inactive_file: 20 } },
  };
  const first = sample(stats);
  assert.equal(first.cpuCores, null);
  assert.equal(first.memory, 70);
  stats.read = "2026-01-01T00:00:04.000Z";
  stats.cpu_stats.cpu_usage.total_usage += 6e9;
  assert.equal(sample(stats, first).cpuCores, 1.5);
  assert.throws(() => sample(stats, sample(stats)), /reset/);
  assert.throws(() => sample({}), /Invalid/);
  assert.throws(() => counters("/unused", "../other-service"));
});

test("a sustained peak belongs to one service, memory and disk caps are immediate", () => {
  const streaks = {};
  const row = { dataBytes: 1024, services: { runner: {}, livekit: {} } };
  for (let i = 0; i < 6; i++) {
    row.services.runner = { memory: 50, maximum: 100, cpuCores: (i % 2) * 3 };
    row.services.livekit = {
      memory: 40,
      maximum: 100,
      cpuCores: (1 - (i % 2)) * 2,
    };
    assert.equal(stopReason(row, streaks), null);
  }
  assert.equal(stopReason(row, streaks), null);
  assert.equal(stopReason(row, streaks), null);
  assert.match(stopReason(row, streaks), /runner CPU/);
  row.services.runner.memory = 80;
  assert.match(stopReason(row, {}), /Memory/);
  row.dataBytes = 3.5 * 1024 ** 3;
  assert.match(stopReason(row, {}), /volume/);
});

test("webinar CPU checks use the assigned quota and keep the combined memory ceiling", () => {
  const cpu = { runner: 3, livekit: 3 };
  const streaks = {};
  const row = {
    dataBytes: 1,
    services: {
      runner: {
        memory: 2.5 * 1024 ** 3,
        maximum: 3328 * 1024 ** 2,
        cpuCores: 0.5,
      },
      livekit: {
        memory: 1.7 * 1024 ** 3,
        maximum: 2560 * 1024 ** 2,
        cpuCores: 2.4,
      },
    },
  };
  for (let i = 0; i < 4; i++) assert.equal(stopReason(row, streaks, cpu), null);
  row.services.livekit.cpuCores = 2.9;
  for (let i = 0; i < 3; i++) assert.equal(stopReason(row, streaks, cpu), null);
  assert.match(stopReason(row, streaks, cpu), /livekit CPU/);
  row.services.livekit.memory = 1.95 * 1024 ** 3;
  assert.match(stopReason(row, {}, cpu), /Memory/);
});
