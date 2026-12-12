import assert from "node:assert/strict";
import test from "node:test";
import {
  fillAudioMarker,
  outboundMediaBytes,
  recordingAudioMarkers,
  scanRecordingAudio,
} from "./recording-audio.mjs";
const samples = 4800 * 10;
function pcm(stage = 1, backstage = 0, count = samples) {
  const a = new Int16Array(count),
    b = new Int16Array(count);
  fillAudioMarker(a, 0, "stage");
  fillAudioMarker(b, 0, "backstage");
  const buffer = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++)
    buffer.writeInt16LE(Math.round(stage * a[i] + backstage * b[i]), i * 2);
  return buffer;
}
test("low-level markers are deterministic across frames without device access", () => {
  const whole = new Int16Array(1920),
    a = new Int16Array(960),
    b = new Int16Array(960);
  fillAudioMarker(whole, 0, "backstage");
  const offset = fillAudioMarker(a, 0, "backstage");
  fillAudioMarker(b, offset, "backstage");
  assert.deepEqual([...a, ...b], [...whole]);
  assert(Math.max(...whole) <= recordingAudioMarkers.amplitude);
  assert.throws(() => fillAudioMarker(a, 0, "guest"));
});
test("stage audio survives chunk boundaries and codec-scale attenuation", () => {
  const scan = scanRecordingAudio(),
    data = pcm(0.25, 0, samples + 137);
  for (let i = 0; i < data.length; i += 997)
    scan.push(data.subarray(i, i + 997));
  const result = scan.finish(samples);
  assert(result.positiveStageCheck && result.negativeBackstageCheck);
  assert.equal(result.decodedSamples, samples + 137);
  assert.equal(result.backstageMarkerWindows, 0);
});
test("recording diagnostics distinguish silence, intermittent stage and mixed tracks without retaining PCM", () => {
  const scan = scanRecordingAudio();
  scan.push(pcm(0));
  assert.equal(scan.diagnostics().peakSample, 0);
  scan.push(pcm(1));
  assert.throws(() => scan.finish(samples), /Stage audio/);
  assert.equal(scan.diagnostics().stageMarkerWindows, 10);
  scan.push(pcm(1, 0.1));
  assert.equal(scan.diagnostics().backstageMarkerWindows, 10);
  assert(Object.values(scan.diagnostics()).every(Number.isFinite));
});
test("silence, wrong source, mixed low-level backstage marker and tail leaks fail closed", () => {
  for (const data of [
    pcm(0),
    pcm(0, 1),
    pcm(1, 0.1),
    pcm(1, 0.01),
    Buffer.concat([pcm(1), pcm(1, 1, 960)]),
  ]) {
    const scan = scanRecordingAudio();
    scan.push(data);
    assert.throws(() => scan.finish(samples), /Stage audio|Backstage audio/);
  }
  const partial = scanRecordingAudio();
  partial.push(pcm().subarray(1));
  assert.throws(() => partial.finish(samples - 1), /Partial/);
  const short = scanRecordingAudio();
  short.push(pcm());
  assert.throws(() => short.finish(), /too short/);
});
test("abrupt stage-only gaps do not look like a private tone, a quiet mix still fails", () => {
  for (const mix of [0, 0.01]) {
    const stage = pcm(),
      other = pcm(0, mix);
    const data = Buffer.alloc(stage.length);
    for (let i = 0; i < samples; i++) {
      const position = (i + Math.floor(i / 11337) * 83) % samples;
      const sample = i % 9983 < 1100 ? 0 : stage.readInt16LE(2 * position);
      data.writeInt16LE(sample + other.readInt16LE(2 * i), 2 * i);
    }
    const scan = scanRecordingAudio();
    scan.push(data);
    assert(
      scan.diagnostics().peakBackstageRms >
        scan.diagnostics().backstageMaximumRms,
    );
    if (mix) assert.throws(() => scan.finish(samples), /Backstage audio/);
    else assert.equal(scan.finish(samples).backstageMarkerWindows, 0);
  }
});
test("audio progress cannot substitute for the independent video RTP counter", () => {
  const stats = [
    {
      stats: {
        case: "outboundRtp",
        value: { stream: { kind: "audio" }, sent: { bytesSent: "1000" } },
      },
    },
    {
      stats: {
        case: "outboundRtp",
        value: { stream: { kind: "video" }, sent: { bytesSent: "12" } },
      },
    },
  ];
  assert.equal(outboundMediaBytes(stats, "audio"), 1000);
  assert.equal(outboundMediaBytes(stats, "video"), 12);
});
