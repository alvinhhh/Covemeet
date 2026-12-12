import { verifyApplication } from "./validation/application-image.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { appendFile, chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { allAbsent, writeEvidence } from "./sip-test-support.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const imageNames = ["APP", "RUNNER", "LIVEKIT", "EGRESS", "POSTGRES", "REDIS", "MAILPIT", "CADDY"];
const digest = /^sha256:[a-f0-9]{64}$/;

export function reviewedImages(env) {
  return Object.fromEntries(imageNames.map((name) => {
    const value = env[`RECORDING_TEST_${name}_IMAGE`];
    assert.match(value ?? "", digest, `Supply RECORDING_TEST_${name}_IMAGE as a reviewed local image ID`);
    return [name, value];
  }));
}

export function localEndpoint(endpoint) {
  assert.match(endpoint, /^(unix:\/\/\/|npipe:\/\/)/, "Recording tests require a local Docker socket");
}

export function scrub(text, secrets = []) {
  let output = String(text);
  for (const secret of secrets.filter(Boolean)) output = output.split(secret).join("[redacted]");
  return output
    .replace(/(access_token=)[^\s&"'<>]+/gi, "$1[redacted token]")
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted token]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[redacted token]");
}

export async function removePlaintext(directory) {
  const parent = await lstat(directory);
  assert.ok(parent.isDirectory() && !parent.isSymbolicLink() && parent.uid === process.getuid() && (parent.mode & 0o077) === 0, "Private owned evidence directory required");
  for (const name of await readdir(directory)) {
    if (!name.endsWith(".mp4")) continue;
    assert.match(name, /^webinar-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.mp4$/, "Unexpected plaintext artifact name");
    const file = path.join(directory, name);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      assert.ok(info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0 && info.nlink === 1, "Private owned plaintext file required");
      const current = await lstat(file);
      assert.ok(current.isFile() && current.dev === info.dev && current.ino === info.ino, "Plaintext file ownership changed");
      await unlink(file);
    } finally { await handle.close(); }
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.log("Set the eight RECORDING_TEST_*_IMAGE inputs to reviewed local image IDs, then pass --execute-reviewed-fixture. See docs/recording-test.md.");
    return;
  }
  const webinar = args.includes("--webinar");
  const audio = args.includes("--audio");
  assert.ok(!audio || webinar, "--audio requires --webinar");
  assert.deepEqual(args, ["--execute-reviewed-fixture", ...(webinar ? ["--webinar"] : []), ...(audio ? ["--audio"] : [])], "Usage: node scripts/recording-test.mjs --execute-reviewed-fixture [--webinar [--audio]]");
  assert.ok(!webinar || process.platform !== "win32", "Webinar verification requires a POSIX host with ffmpeg");
  process.umask(0o077);
  const images = reviewedImages(process.env);
  const exec = promisify(execFile);
  const dockerEnv = Object.fromEntries([
    "PATH", "HOME", "TMPDIR", "LANG", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH",
  ].filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("Recording fixture interrupted"));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const deadline = setTimeout(() => abort.abort(new Error("Recording fixture exceeded its twelve-minute deadline")), 12 * 60_000);
  let results, runtime, compose, attempted = false, failure;
  let secrets = [];
  const evidence = { startedAt: new Date().toISOString(), images, webinar, audio, passed: false, cleanup: {} };
  async function execute(bin, command, timeout = 10_000, cleanup = false) {
    let output;
    try {
      output = await exec(bin, command, {
        cwd: root, env: dockerEnv, timeout, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024,
        ...(cleanup ? {} : { signal: abort.signal }),
      });
      return output.stdout.trim();
    } catch (error) {
      output = error;
      throw new Error(abort.signal.aborted && !cleanup ? "Recording fixture interrupted or timed out" : `${bin === "docker" ? `Docker ${command[0]}` : "Recording verification command"} failed`);
    } finally {
      if (results && output) await appendFile(path.join(results, "execution.log"),
        scrub((output.stdout || "") + (output.stderr || ""), secrets), { mode: 0o600 });
    }
  }
  const docker = (command, timeout, cleanup) => execute("docker", command, timeout, cleanup);
  const resourceList = async (kind) => docker([
    kind, "ls", ...(kind === "container" ? ["--all"] : []), "--quiet", "--filter",
    `label=com.docker.compose.project=${evidence.project}`,
  ], 10_000, true);
  async function absent() {
    const state = {};
    for (const [kind, key] of [["container", "containersAbsent"], ["network", "networksAbsent"], ["volume", "volumesAbsent"]]) {
      try { state[key] = (await resourceList(kind)) === ""; }
      catch { state[key] = false; }
    }
    return state;
  }
  try {
    const context = dockerEnv.DOCKER_CONTEXT || await docker(["context", "show"]);
    localEndpoint((!dockerEnv.DOCKER_CONTEXT && dockerEnv.DOCKER_HOST) ||
      await docker(["context", "inspect", context, "--format", "{{.Endpoints.docker.Host}}"]));
    for (const image of Object.values(images))
      assert.equal(await docker(["image", "inspect", "--format", "{{.Id}}", image]), image);
    evidence.applicationSha256 = await verifyApplication(images.APP, images.RUNNER, dockerEnv);
    const capacity = JSON.parse(await docker(["info", "--format", '{"cpus":{{.NCPU}},"bytes":{{.MemTotal}}}']));
    if (capacity.cpus < 6) {
      assert.ok(
        process.platform === "linux" && capacity.cpus >= 4 &&
          capacity.bytes >= 12 * 1024 ** 3 && !(await docker(["ps", "-q"])),
        "Smaller hosts require an idle Linux Docker engine, four CPUs and 12 GiB memory",
      );
    }
    assert.ok(capacity.bytes >= 6 * 1024 ** 3, "Docker needs at least 6 GiB memory");
    evidence.capacity = capacity;
    if (webinar) await execute("ffmpeg", ["-version"]);
    evidence.project = `covemeet-recording-test-${randomBytes(6).toString("hex")}`;
    await mkdir(path.join(root, "runtime"), { recursive: true, mode: 0o700 });
    runtime = await mkdtemp(path.join(root, "runtime/recording-test-"));
    results = path.join(root, "test-results/recording", evidence.project);
    await mkdir(results, { recursive: true, mode: 0o700 });
    const secret = () => randomBytes(32).toString("hex");
    const values = {
      ...Object.fromEntries(Object.entries(images).map(([name, value]) => [`${name}_IMAGE`, value])),
      EGRESS_CPUS: Math.min(capacity.cpus, 4.5),
      DIRECTORY: runtime, RESULTS: results, UID: process.getuid?.() ?? 1000, GID: process.getgid?.() ?? 1000,
      RECORDING: String(!webinar), WEBINAR: String(webinar), AUDIO: String(audio),
      DB_PASSWORD: secret(), REDIS_PASSWORD: secret(), SESSION_SECRET: secret(), CREATION_KEY: secret(),
      LIVEKIT_KEY: `fixture${randomBytes(12).toString("hex")}`, LIVEKIT_SECRET: secret(), KEK: randomBytes(32).toString("base64"),
    };
    secrets = [values.DB_PASSWORD, values.REDIS_PASSWORD, values.SESSION_SECRET, values.CREATION_KEY, values.LIVEKIT_KEY, values.LIVEKIT_SECRET, values.KEK];
    values.EGRESS_CONFIG = JSON.stringify({ api_key: values.LIVEKIT_KEY, api_secret: values.LIVEKIT_SECRET,
      ws_url: "ws://livekit:7880", insecure: true, enable_chrome_sandbox: true,
      redis: { address: "redis:6379", password: values.REDIS_PASSWORD }, log_level: "warn" });
    const envFile = path.join(runtime, "fixture.env");
    await writeFile(envFile, Object.entries(values).map(([key, value]) => `RECORDING_TEST_${key}=${value}`).join("\n") + "\n", { mode: 0o600 });
    await writeFile(path.join(runtime, "livekit.yaml"), JSON.stringify({ port: 7880,
      rtc: { tcp_port: 7881, udp_port: 7882, use_external_ip: false },
      redis: { address: "redis:6379", password: values.REDIS_PASSWORD },
      keys: { [values.LIVEKIT_KEY]: values.LIVEKIT_SECRET }, logging: { level: "warn" } }), { mode: 0o600 });
    await writeFile(path.join(runtime, "Caddyfile"), "{\n admin off\n auto_https off\n}\n:4100 {\n reverse_proxy api:4100\n}\n", { mode: 0o600 });
    await writeFile(path.join(runtime, "validation.env"), "\n", { mode: 0o600 });
    for (const name of ["media-controls.mjs", "recording-audio.mjs"]) {
      await copyFile(path.join(root, "scripts/validation", name), path.join(runtime, name));
      await chmod(path.join(runtime, name), 0o444);
    }
    evidence.audioHelperSha256 = createHash("sha256").update(await readFile(path.join(runtime, "recording-audio.mjs"))).digest("hex");
    if (webinar) {
      await copyFile(path.join(root, "scripts/validation/verify-webinar-recording.mjs"), path.join(runtime, "verify-webinar-recording.mjs"));
      await chmod(path.join(runtime, "verify-webinar-recording.mjs"), 0o444);
      evidence.verifierSha256 = createHash("sha256").update(await readFile(path.join(runtime, "verify-webinar-recording.mjs"))).digest("hex");
    }
    for (const name of ["livekit.yaml", "Caddyfile", "validation.env"])
      await chmod(path.join(runtime, name), 0o444);
    evidence.scriptSha256 = createHash("sha256").update(await readFile(path.join(runtime, "media-controls.mjs"))).digest("hex");
    await writeEvidence(path.join(runtime, "owner.json"), { project: evidence.project, results, images });
    compose = ["compose", "--project-name", evidence.project, "--env-file", envFile, "-f", path.join(root, "infra/compose.recording-test.yaml")];
    const config = JSON.parse(await docker([...compose, "config", "--format", "json"]));
    assert.equal(config.name, evidence.project);
    assert.equal(config.services.api.image, images.APP);
    assert.equal(config.services.runner.image, images.RUNNER);
    assert.equal(config.services.runner.environment.VALIDATION_WEBINAR_AUDIO, String(audio));
    assert.equal(config.services.egress.environment.EGRESS_CONFIG_BODY, values.EGRESS_CONFIG);
    assert.equal(Number(config.services.egress.cpus), values.EGRESS_CPUS);
    assert.equal(config.networks.default.internal, true);
    for (const spec of Object.values(config.services)) {
      assert.equal((spec.ports ?? []).length, 0, "Fixture must not publish host ports");
      assert.ok(!spec.privileged && spec.mem_limit > 0 && Number(spec.cpus) > 0);
      assert.ok(!spec.build && !spec.network_mode);
    }
    for (const volume of Object.values(config.volumes)) {
      assert.ok(!volume.external && volume.name.startsWith(`${evidence.project}_`));
      assert.equal(volume.driver_opts.type, "tmpfs");
    }
    assert.ok(allAbsent(await absent()), "Generated project already has resources; refusing to touch it");
    attempted = true;
    const preflight = [...compose, "run", "-T", "--rm", "--no-deps", "--pull", "never", "--entrypoint"];
    assert.equal(await docker([...preflight, "id", "egress", "-u"], 20_000), "1000", "Egress must use the production spool owner UID 1000");
    await docker([...compose, "up", "-d", "--wait", "--wait-timeout", "90", "--no-build", "--pull", "never", "postgres", "redis", "mailpit", "livekit", "api", "core", "egress"], 120_000);
    const ids = (await docker([...compose, "ps", "--quiet"])).split(/\s+/);
    assert.equal(ids.length, 7);
    const inspected = await docker(["inspect", "--format", '{"id":{{json .Id}},"privileged":{{json .HostConfig.Privileged}},"ports":{{json .HostConfig.PortBindings}},"networks":{{json .NetworkSettings.Networks}},"cpu":{{.HostConfig.NanoCpus}},"memory":{{.HostConfig.Memory}}}', ...ids]);
    for (const row of inspected.split("\n").map((line) => JSON.parse(line))) {
      assert.equal(row.privileged, false);
      assert.equal(Object.keys(row.ports ?? {}).length, 0);
      assert.deepEqual(Object.keys(row.networks), [`${evidence.project}_default`]);
      assert.ok(row.cpu > 0 && row.memory > 0);
    }
    try {
      await docker([...compose, "run", "-T", "--no-deps", "--pull", "never", "runner"], 600_000);
    } finally {
      // Keep only resource counters. Recorder logs can include private meeting data.
      const usage = await docker([...compose, "exec", "-T", "egress", "cat",
        "/sys/fs/cgroup/cpu.stat", "/sys/fs/cgroup/memory.events"], 5000).catch(() => "");
      evidence.recorderResources = Object.fromEntries(usage.split("\n").flatMap((line) => {
        const match = /^(usage_usec|nr_periods|nr_throttled|throttled_usec|oom|oom_kill|high|max) (\d+)$/.exec(line);
        return match ? [[match[1], Number(match[2])]] : [];
      }));
    }
    const reportFile = path.join(results, "media-controls.json");
    if (webinar) await execute(process.execPath, [path.join(runtime, "verify-webinar-recording.mjs"), reportFile], 120_000);
    const report = JSON.parse(scrub(await readFile(reportFile, "utf8"), secrets));
    await writeEvidence(reportFile, report);
    assert.equal(report.result, "passed");
    assert.deepEqual(report.cleanup, { meetingEnded: true, sfuRoomsRemoved: true, relayClosed: true });
    assert.deepEqual(report.safety, {
      generatedVideoOnly: !audio, ...(audio ? { generatedAudioMarkers: true } : {}),
      audioSources: audio ? 2 : 0, deviceAccess: false, mediaPlayback: false,
    });
    if (webinar) {
      assert.equal(report.webinarRecording?.contentVerification, "passed");
      assert.equal(report.webinarRecording?.plaintextRemoved, true);
      assert.equal(report.webinarRecording?.content?.scannedEveryFrame, true);
      assert.equal(report.webinarRecording?.content?.privateFrames, 0);
      evidence.content = report.webinarRecording.content;
      if (audio) {
        const markers = report.webinarRecording.audio;
        assert.equal(markers?.enabled, true);
        assert.equal(markers.sourcesStopped, true);
        assert.equal(markers.contentVerification, "passed");
        assert.equal(markers.content?.positiveStageCheck, true);
        assert.equal(markers.content?.negativeBackstageCheck, true);
        evidence.audioContent = markers.content;
        evidence.audioCoverage = markers.coverage;
      }
    }
    const downloaded = report.checks.find((check) => check.name === "encrypted recording downloads with emailed password; wrong password, revoked link and recording-off are denied");
    assert.ok(downloaded?.passed && downloaded.passwordDeliveredToLocalMailpit && downloaded.plaintextBytes > 1024 && digest.test(`sha256:${downloaded.decryptedSha256}`));
    const storage = JSON.parse(await docker([...compose, "exec", "-T", "api", "node", "-e", String.raw`
      const fs=require('node:fs'), crypto=require('node:crypto');
      console.log(JSON.stringify({raw:fs.readdirSync('/recordings/raw'),encrypted:fs.readdirSync('/recordings/encrypted').map(name=>{
        const data=fs.readFileSync('/recordings/encrypted/'+name);
        return {name,bytes:data.length,prefix:data.subarray(0,8).toString('hex'),sha256:crypto.createHash('sha256').update(data).digest('hex')};
      })}));
    `]));
    assert.deepEqual(storage.raw, []);
    assert.equal(storage.encrypted.length, 1);
    assert.equal(storage.encrypted[0].prefix, Buffer.from("MPREC001").toString("hex"));
    await writeEvidence(path.join(results, "storage.json"), storage);
    evidence.checks = report.checks.length;
    evidence.recording = downloaded;
    evidence.passed = true;
  } catch (error) {
    failure = new Error(scrub(error.message, secrets));
  } finally {
    clearTimeout(deadline);
    if (attempted) {
      try { await docker([...compose, "logs", "--no-color", "--tail", "150"], 15_000, true); } catch {}
      try { await docker([...compose, "down", "--volumes", "--remove-orphans", "--timeout", "15"], 90_000, true); } catch {}
      evidence.cleanup = await absent();
    } else evidence.cleanup = evidence.project ? await absent() : { containersAbsent: true, networksAbsent: true, volumesAbsent: true };
    evidence.projectStartAttempted = attempted;
    if (attempted && !allAbsent(evidence.cleanup)) failure = new Error(`Fixture cleanup is unconfirmed; recover only the project in ${runtime}/owner.json`);
    if (results && webinar) {
      try {
        assert.ok(allAbsent(evidence.cleanup), "Stop owned containers before plaintext cleanup");
        await removePlaintext(results);
        evidence.cleanup.plaintextRemoved = true;
      } catch {
        evidence.cleanup.plaintextRemoved = false;
        failure ??= new Error("Plaintext cleanup could not be confirmed; inspect the private result directory");
      }
    }
    evidence.passed = evidence.passed && !failure && allAbsent(evidence.cleanup);
    evidence.finishedAt = new Date().toISOString();
    if (failure) evidence.failure = failure.message;
    if (runtime && (!attempted || allAbsent(evidence.cleanup))) await rm(runtime, { recursive: true });
    if (results) await writeEvidence(path.join(results, "result.json"), evidence);
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
  if (results) console.log(`Recording test evidence: ${results}`);
  if (failure) throw failure;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
