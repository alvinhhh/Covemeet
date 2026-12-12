import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

// Decode every frame and optionally synthetic audio, without rendering or playback. The color thresholds
// identify the two fixture publishers after video compression and grid scaling.
const width = 160, height = 90, frameBytes = width * height * 3;
// Check decoded coverage, including gaps hidden by MP4 track timestamps.
// The service encodes 24 fps video and the decoder outputs 48 kHz mono PCM.
function checkCoverage(frames, decodedSamples) {
  const videoSeconds = frames / 24;
  const audioSeconds = decodedSamples / 48000;
  assert(Math.abs(videoSeconds - audioSeconds) <= 1,
    `Recording duration mismatch (${videoSeconds.toFixed(2)}s video, ${audioSeconds.toFixed(2)}s audio)`);
  return { videoSeconds, audioSeconds };
}
function scanFrames() {
  let pending = Buffer.alloc(0), frames = 0, stageFrames = 0, privateFrames = 0;
  return {
    push(chunk) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= frameBytes) {
        const frame = pending.subarray(0, frameBytes);
        pending = pending.subarray(frameBytes);
        let stage = 0, backstage = 0;
        for (let i = 0; i < frame.length; i += 3) {
          if (frame[i + 2] > 150 && frame[i] < 100 && frame[i + 1] < 120) stage++;
          if (frame[i] > 150 && frame[i + 1] < 100 && frame[i + 2] < 100) backstage++;
        }
        frames++;
        if (stage >= width * height * 0.05) stageFrames++;
        if (backstage >= width * height * 0.005) privateFrames++;
      }
    },
    finish(minimumFrames = 480) {
      assert.equal(pending.length, 0, "Partial decoded frame");
      assert(frames >= minimumFrames, "Recording was too short");
      assert(stageFrames >= frames * 0.8, "Stage marker missing from recorded content");
      assert.equal(privateFrames, 0, "Backstage marker leaked into recorded content");
      return { frames, stageFrames, privateFrames, scannedEveryFrame: true,
        scaledWidth: width, scaledHeight: height,
        stagePixelThreshold: 0.05, backstagePixelThreshold: 0.005 };
    },
  };
}
if (process.argv.includes("--self-check")) {
  const frame = (rgb) => Buffer.from(Array.from({ length: width * height }, () => rgb).flat());
  const stage = frame([32, 64, 224]), backstage = frame([224, 32, 32]), blank = frame([0, 0, 0]);
  const pass = scanFrames();
  pass.push(stage.subarray(0, 17)); pass.push(stage.subarray(17));
  assert.equal(pass.finish(1).stageFrames, 1);
  for (const bad of [backstage, blank]) {
    const scan = scanFrames(); scan.push(bad); assert.throws(() => scan.finish(1));
  }
  const leak = scanFrames(); leak.push(stage); leak.push(backstage);
  assert.throws(() => leak.finish(1), /Backstage marker|Stage marker/);
  const partial = scanFrames(); partial.push(stage.subarray(1));
  assert.throws(() => partial.finish(1), /Partial decoded frame/);
  assert.equal(checkCoverage(720, 48000 * 30).audioSeconds, 30);
  assert.throws(() => checkCoverage(1078, 1077777), /duration mismatch/);
  assert.throws(() => checkCoverage(720, 48000 * 34), /duration mismatch/);
  console.log("Webinar recording frame checks passed");
  process.exit(0);
}
assert.equal(process.argv.length, 3, "Usage: node verify-webinar-recording.mjs /absolute/report.json");
assert(path.isAbsolute(process.argv[2]), "Absolute report path required");
process.umask(0o077);
const reportPath = process.argv[2], directory = path.dirname(reportPath);
const privateFile = (info) => {
  assert(info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0,
    "Private owned file required");
};
const directoryInfo = await lstat(directory);
assert(directoryInfo.isDirectory() && directoryInfo.uid === process.getuid() &&
  (directoryInfo.mode & 0o077) === 0, "Private owned evidence directory required");
privateFile(await lstat(reportPath));
const report = JSON.parse(await readFile(reportPath, "utf8"));
assert(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(report.runId));
const artifact = report.webinarRecording?.artifact;
assert(artifact?.name === `webinar-${report.runId}.mp4`, "Artifact/run binding mismatch");
assert(/^[a-f0-9]{64}$/.test(artifact.sha256) && Number.isSafeInteger(artifact.bytes) &&
  artifact.bytes > 1024 && artifact.bytes <= 64 * 1024 * 1024, "Invalid recording receipt");
const videoPath = path.join(directory, artifact.name);
let input, inputIdentity, child, interrupted = false, failure;
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => { interrupted = true; child?.kill("SIGKILL"); });
try {
  input = await open(videoPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  const info = await input.stat(); privateFile(info);
  inputIdentity = { dev: info.dev, ino: info.ino };
  assert.equal(info.size, artifact.bytes, "Recording size changed");
  const hash = createHash("sha256");
  for await (const chunk of input.createReadStream({ autoClose: false, start: 0 })) hash.update(chunk);
  assert.equal(hash.digest("hex"), artifact.sha256, "Recording hash changed");
  assert.equal(report.result, "capture-ready", "Capture or cleanup did not complete");
  assert(!report.failure && !report.recordingCleanupFailure);
  assert(["meetingEnded", "sfuRoomsRemoved", "relayClosed"].every((key) => report.cleanup?.[key] === true));
  assert(report.webinarRecording.cleanup.exactEgressTerminal &&
    report.webinarRecording.cleanup.linkRevoked);
  assert(!interrupted, "Recording verification interrupted");
  // Open the already-verified descriptor again through /dev/fd; no URL or shell input.
  const audioExpected = report.webinarRecording.audio?.enabled === true;
  assert(process.env.VALIDATION_WEBINAR_AUDIO !== "true" || audioExpected, "Audio capture receipt missing");
  let audioScan;
  if (audioExpected) {
    const audio = report.webinarRecording.audio;
    const helper = await import("./recording-audio.mjs");
    assert.deepEqual(audio.markers, helper.recordingAudioMarkers, "Synthetic marker receipt changed");
    assert(audio.synthetic === true && audio.playback === false && audio.sourcesStopped === true,
      "Synthetic audio capture cleanup incomplete");
    assert(report.safety.generatedVideoOnly === false && report.safety.generatedAudioMarkers === true &&
      report.safety.audioSources === 2 && report.safety.deviceAccess === false && report.safety.mediaPlayback === false,
      "Synthetic audio safety receipt missing");
    const progress = audio.sourceProgress;
    assert(progress?.samples === 15 && progress.intervalMilliseconds === 2000, "Audio observation window missing");
    for (const role of ["stage", "backstage"]) {
      assert(progress.after[`${role}Bytes`] > progress.before[`${role}Bytes`] &&
        progress.after[`${role}Samples`] - progress.before[`${role}Samples`] >= helper.recordingAudioMarkers.sampleRate * 20,
        "Both synthetic audio sources must remain active during capture");
    }
    audioScan = helper.scanRecordingAudio();
  }
  const scan = scanFrames();
  const audioArgs = audioScan ? ["-map", "0:a", "-vn", "-sn", "-dn", "-ac", "1", "-ar", "48000",
    "-c:a", "pcm_s16le", "-f", "s16le", "pipe:4"] : [];
  child = spawn("ffmpeg", ["-v", "error", "-nostdin", "-threads", "1",
    "-filter_threads", "1", "-protocol_whitelist", "file,pipe", "-i", "/dev/fd/3",
    "-map", "0:v:0", "-an", "-sn", "-dn", "-vf", "scale=160:90",
    "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1", ...audioArgs],
    { stdio: ["ignore", "pipe", "ignore", input.fd, ...(audioScan ? ["pipe"] : [])] });
  const finished = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error("Recording decoder failed")));
  });
  // Attach rejection handling before reading stdout so a spawn failure cannot become unhandled.
  void finished.catch(() => {});
  const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
  try {
    let decodedBytes = 0;
    await Promise.all([
      (async () => { for await (const chunk of child.stdout) {
        decodedBytes += chunk.length;
        assert(decodedBytes <= frameBytes * 24 * 120, "Unexpected recording duration");
        scan.push(chunk);
      } })(),
      ...(audioScan ? [(async () => { for await (const chunk of child.stdio[4]) audioScan.push(chunk); })()] : []),
    ]);
    await finished;
    assert(!interrupted, "Recording verification interrupted");
    report.webinarRecording.content = scan.finish();
    if (audioScan) {
      try {
        report.webinarRecording.audio.coverage = checkCoverage(
          report.webinarRecording.content.frames, audioScan.diagnostics().decodedSamples,
        );
        report.webinarRecording.audio.content = audioScan.finish();
      } finally {
        report.webinarRecording.audio.decoded = audioScan.diagnostics();
      }
      const listener = report.webinarRecording.audio.audience;
      assert(listener && !listener.failed && !listener.unexpected && listener.windows >= 200 &&
        listener.stageMarkerWindows >= 0.8 * listener.windows && listener.backstageMarkerWindows === 0,
        "Audience did not receive isolated stage audio");
      report.webinarRecording.audio.contentVerification = "passed";
    }
    report.webinarRecording.contentVerification = "passed";
  } finally { clearTimeout(timer); child.kill("SIGKILL"); await finished.catch(() => {}); }
} catch (error) {
  failure = String(error.message || error);
  report.failure ??= { stage: "webinar recording content", message: failure };
  report.result = "failed";
  report.webinarRecording.contentVerification = "failed";
  if (report.webinarRecording.audio?.enabled) report.webinarRecording.audio.contentVerification = "failed";
} finally {
  await input?.close().catch(() => {});
  try {
    // Reject replacement files instead of deleting an unrelated path.
    const current = await lstat(videoPath); privateFile(current);
    assert(inputIdentity && current.dev === inputIdentity.dev && current.ino === inputIdentity.ino,
      "Recording file ownership changed");
    await unlink(videoPath);
    report.webinarRecording.plaintextRemoved = true;
  } catch (error) {
    failure ??= "Recording plaintext cleanup failed";
    report.failure ??= { stage: "webinar recording plaintext cleanup", message: failure };
    report.result = "failed";
    report.webinarRecording.plaintextRemoved = false;
  }
  if (!failure) report.result = "passed";
  report.recordingVerifiedAt = new Date().toISOString();
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
}
if (failure) { console.error(failure); process.exitCode = 1; }
else console.log(`Recording passed: ${report.webinarRecording.content.frames} decoded frames; no backstage marker; ${report.webinarRecording.audio?.enabled ? "synthetic audio isolated; " : ""}plaintext removed`);
