import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export const recordingAudioMarkers = Object.freeze({
  version: 2,
  stageHz: 750,
  backstageHz: 1830,
  sampleRate: 48000,
  // About -21 dBFS RMS before encoding. The stream never goes to an output device.
  amplitude: 4096,
  samplesPerFrame: 960,
});
export function fillAudioMarker(samples, offset, role) {
  assert(
    samples instanceof Int16Array &&
      Number.isSafeInteger(offset) &&
      offset >= 0,
  );
  assert(role === "stage" || role === "backstage");
  const frequency = recordingAudioMarkers[`${role}Hz`];
  for (let i = 0; i < samples.length; i++)
    samples[i] = Math.round(
      recordingAudioMarkers.amplitude *
        Math.sin(
          (2 * Math.PI * frequency * (offset + i)) /
            recordingAudioMarkers.sampleRate,
        ),
    );
  return offset + samples.length;
}
export function outboundMediaBytes(stats, kind) {
  return stats
    .filter(
      (entry) =>
        entry.stats.case === "outboundRtp" &&
        entry.stats.value.stream?.kind === kind,
    )
    .reduce(
      (total, entry) => total + Number(entry.stats.value.sent?.bytesSent || 0),
      0,
    );
}
export async function publishRecordingAudio(room, role, rtc) {
  assert(role === "stage" || role === "backstage");
  const { sampleRate, samplesPerFrame } = recordingAudioMarkers;
  const source = new rtc.AudioSource(sampleRate, 1, 500);
  const track = rtc.LocalAudioTrack.createAudioTrack(
    `synthetic-recording-${role}`,
    source,
  );
  const options = new rtc.TrackPublishOptions();
  options.source = rtc.TrackSource.SOURCE_MICROPHONE;
  options.dtx = false;
  let publication;
  try {
    publication = await room.localParticipant.publishTrack(track, options);
  } catch (error) {
    await track.close(true).catch(() => {});
    await source.close().catch(() => {});
    throw error;
  }
  const abort = new AbortController();
  let stopped = false,
    frames = 0,
    offset = 0,
    failure,
    closing;
  // Keep 240 ms queued so a late JS timer doesn't create gaps in the encoder.
  let nextFrame = performance.now() - 240;
  const task = (async () => {
    while (!stopped) {
      const frame = rtc.AudioFrame.create(sampleRate, 1, samplesPerFrame);
      offset = fillAudioMarker(frame.data, offset, role);
      await source.captureFrame(frame);
      frames++;
      nextFrame += 20;
      await delay(Math.max(0, nextFrame - performance.now()), undefined, {
        signal: abort.signal,
      }).catch(() => {});
    }
  })().catch((error) => {
    if (!stopped) failure = error;
  });
  return {
    snapshot() {
      assert(!failure, "Synthetic recording audio source failed");
      return { frames, samples: frames * samplesPerFrame };
    },
    close() {
      if (closing) return closing;
      stopped = true;
      abort.abort();
      source.clearQueue();
      closing = (async () => {
        const operations = await Promise.allSettled([
          room.localParticipant.unpublishTrack(publication.sid, true),
          source.close(),
        ]);
        await track.close(true).catch(() => {});
        await task;
        return operations.every((result) => result.status === "fulfilled");
      })();
      return closing;
    },
  };
}

// Mono signed-16 PCM from an FD-only decoder. Tone RMS is measured in PCM units.
// A Hann window and separated, non-harmonic markers tolerate codec/resampler noise.
const windowSamples = 4800,
  windowBytes = windowSamples * 2;
const stageMinimumRms = 32,
  backstageMaximumRms = 8;
// A gap in an otherwise clean stage sine produces a broadband click. Compare
// nearby frequencies to separate that transient from a quiet, narrow tone.
// Strong energy always fails, even if nearby bands are loud too.
const referenceOffsetsHz = [-120, -80, -40, 40, 80, 120];
const strongMarkerRms = 64;
const minimumContrast = 3;
const weights = Float64Array.from(
  { length: windowSamples },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (windowSamples - 1)),
);
const weightSum = weights.reduce((sum, value) => sum + value, 0);
function markerRms(samples, frequency) {
  let peak = 0;
  for (const adjustment of [-10, 0, 10]) {
    const coefficient =
      2 *
      Math.cos(
        (2 * Math.PI * (frequency + adjustment)) /
          recordingAudioMarkers.sampleRate,
      );
    let previous = 0,
      older = 0;
    for (let i = 0; i < windowSamples; i++) {
      const current = samples[i] * weights[i] + coefficient * previous - older;
      older = previous;
      previous = current;
    }
    peak = Math.max(
      peak,
      Math.sqrt(
        Math.max(
          0,
          2 *
            (previous * previous +
              older * older -
              coefficient * previous * older),
        ),
      ) / weightSum,
    );
  }
  return peak;
}
export function scanRecordingAudio() {
  let pending = Buffer.alloc(0),
    lastWindow,
    decodedBytes = 0,
    windows = 0,
    stageWindows = 0,
    backstageWindows = 0,
    peakStageRms = 0,
    peakBackstageRms = 0,
    peakDistinctRms = 0,
    peakSample = 0;
  const scan = (buffer) => {
    const samples = Int16Array.from({ length: windowSamples }, (_, i) =>
      buffer.readInt16LE(i * 2),
    );
    for (const sample of samples)
      peakSample = Math.max(peakSample, Math.abs(sample));
    const stage = markerRms(samples, recordingAudioMarkers.stageHz),
      backstage = markerRms(samples, recordingAudioMarkers.backstageHz);
    windows++;
    if (stage >= stageMinimumRms) stageWindows++;
    if (backstage >= backstageMaximumRms) {
      const background = referenceOffsetsHz
        .map((offset) =>
          markerRms(samples, recordingAudioMarkers.backstageHz + offset),
        )
        .sort((a, b) => a - b);
      const median = (background[2] + background[3]) / 2;
      if (
        backstage >= strongMarkerRms ||
        backstage >= median * minimumContrast
      ) {
        backstageWindows++;
        peakDistinctRms = Math.max(peakDistinctRms, backstage);
      }
    }
    peakStageRms = Math.max(peakStageRms, stage);
    peakBackstageRms = Math.max(peakBackstageRms, backstage);
  };
  const diagnostics = () => ({
    decodedSamples: decodedBytes / 2,
    windows,
    stageMarkerWindows: stageWindows,
    backstageMarkerWindows: backstageWindows,
    peakStageRms,
    peakBackstageRms,
    peakDistinctRms,
    minimumContrast,
    strongMarkerRms,
    peakSample,
    stageMinimumRms,
    backstageMaximumRms,
    sampleRate: recordingAudioMarkers.sampleRate,
    windowSamples,
  });
  return {
    diagnostics,
    push(chunk) {
      decodedBytes += chunk.length;
      assert(
        decodedBytes <= recordingAudioMarkers.sampleRate * 2 * 120,
        "Unexpected decoded audio duration",
      );
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= windowBytes) {
        lastWindow = Buffer.from(pending.subarray(0, windowBytes));
        scan(lastWindow);
        pending = pending.subarray(windowBytes);
      }
    },
    finish(minimumSamples = recordingAudioMarkers.sampleRate * 20) {
      assert.equal(decodedBytes % 2, 0, "Partial decoded audio sample");
      assert(
        decodedBytes / 2 >= minimumSamples && windows > 0,
        "Recorded audio was too short",
      );
      // An end-aligned window includes every tail sample without dropping a short suffix.
      if (pending.length) {
        assert(lastWindow);
        scan(Buffer.concat([lastWindow, pending]).subarray(-windowBytes));
      }
      assert(
        stageWindows >= windows * 0.8,
        "Stage audio marker missing from recording",
      );
      assert.equal(
        backstageWindows,
        0,
        "Backstage audio marker leaked into recording",
      );
      return {
        ...diagnostics(),
        positiveStageCheck: true,
        negativeBackstageCheck: true,
        allDecodedSamplesCovered: true,
        playback: false,
      };
    },
  };
}
