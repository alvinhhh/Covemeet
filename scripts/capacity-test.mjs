// All media and credentials stay on a fresh, internal Docker network.
import assert from "node:assert/strict";
import { rtcBatchIO } from "./production.mjs";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  counters,
  forwardingWarnings,
  sample,
  stopReason,
} from "./validation/capacity/resources.mjs";

const profiles = { meeting: 100, webinar: 1001, "turn-tls": 3 };
const [flag, profile] = process.argv.slice(2);
if (
  flag !== "--execute-reviewed-fixture" ||
  !Object.hasOwn(profiles, profile) ||
  process.argv.length !== 4
) {
  console.error(
    "Usage: node scripts/capacity-test.mjs --execute-reviewed-fixture meeting|webinar|turn-tls",
  );
  process.exit(flag ? 2 : 0);
}
process.umask(0o077);
const webinar = profile === "webinar";
const cpuLimits = { runner: 3, livekit: webinar ? 3 : 2 };
const requiredCpus = webinar ? 8 : 6;
const root = fileURLToPath(new URL("..", import.meta.url));
const images = {
  app: process.env.COVEMEET_APP_IMAGE,
  livekit: process.env.COVEMEET_LIVEKIT_IMAGE,
  postgres:
    process.env.COVEMEET_POSTGRES_IMAGE ?? "covemeet-postgres:17.12-alpine3.24",
  redis: process.env.COVEMEET_REDIS_IMAGE ?? "covemeet-redis:8.2.13-alpine3.22",
};
for (const key of ["COVEMEET_POSTGRES_IMAGE", "COVEMEET_REDIS_IMAGE"])
  if (process.env[key] !== undefined)
    assert.match(
      process.env[key],
      /^sha256:[a-f0-9]{64}$/,
      `Set ${key} to a local image ID`,
    );
for (const key of ["app", "livekit"])
  assert.match(
    images[key] ?? "",
    /^sha256:[a-f0-9]{64}$/,
    "Set COVEMEET_APP_IMAGE and COVEMEET_LIVEKIT_IMAGE to local image IDs",
  );
const run = promisify(execFile);
const dockerEnv = Object.fromEntries(
  ["PATH", "HOME", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST"]
    .filter((k) => process.env[k])
    .map((k) => [k, process.env[k]]),
);
const docker = async (args, extra = {}, timeout = 30_000) =>
  (
    await run("docker", args, {
      cwd: root,
      env: { ...dockerEnv, ...extra },
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
    })
  ).stdout.trim();
const context = dockerEnv.DOCKER_CONTEXT || (await docker(["context", "show"]));
const endpoint =
  (!dockerEnv.DOCKER_CONTEXT && dockerEnv.DOCKER_HOST) ||
  (await docker([
    "context",
    "inspect",
    context,
    "--format",
    "{{.Endpoints.docker.Host}}",
  ]));
assert.match(endpoint, /^unix:\/\/\//, "Use a local Unix Docker socket");
const socket = fileURLToPath(endpoint.replace(/^unix:/, "file:"));
const info = JSON.parse(
  await docker([
    "info",
    "--format",
    '{"cpus":{{.NCPU}},"bytes":{{.MemTotal}},"arch":"{{.Architecture}}"}',
  ]),
);
const arch = {
  aarch64: "arm64",
  arm64: "arm64",
  x86_64: "amd64",
  amd64: "amd64",
}[info.arch];
assert.ok(
  arch && info.cpus >= 4 && info.bytes >= 7.5 * 1024 ** 3,
  "Docker needs at least four CPUs and 8 GB memory",
);
const existing = (await docker(["ps", "--no-trunc", "-q"]))
  .split("\n")
  .filter(Boolean);
if (info.cpus < requiredCpus)
  assert.ok(
    process.platform === "linux" &&
      info.bytes >= 12 * 1024 ** 3 &&
      !existing.length,
    "Smaller hosts require an idle Linux Docker engine and 12 GiB memory",
  );
if (existing.length) {
  const rows = (
    await docker([
      "stats",
      "--no-stream",
      "--format",
      "{{.CPUPerc}} {{.MemPerc}}",
      ...existing,
    ])
  ).split("\n");
  assert.ok(
    rows.reduce((sum, row) => sum + parseFloat(row), 0) <= 160,
    "Other containers are busy",
  );
  const usage = await Promise.all(
    existing.map((id) =>
      counters(socket, id).then((stats) => sample(stats).memory),
    ),
  );
  assert.ok(
    usage.reduce((n, value) => n + value, 0) < 1.25 * 1024 ** 3,
    "Insufficient Docker memory headroom",
  );
}
for (const [name, image] of Object.entries(images)) {
  const id = await docker(["image", "inspect", "--format", "{{.Id}}", image]);
  assert.match(id, /^sha256:[a-f0-9]{64}$/);
  if (image.startsWith("sha256:")) assert.equal(id, image);
  images[name] = id;
}
const uid = process.getuid() + ":" + process.getgid();
assert.ok(process.getuid(), "Run as an unprivileged user");
const random = () => randomBytes(32).toString("hex");
const id = random().slice(0, 16),
  project = "covemeet-capacity-" + id;
const label = "covemeet.capacity=" + id;
const volume = project + "-pgdata";
const tls = profile === "turn-tls";
const results = path.join(root, "test-results/capacity", project);
await mkdir(results, { recursive: true, mode: 0o700 });
await mkdir(path.join(root, "runtime"), { recursive: true, mode: 0o700 });
const tmp = await mkdtemp(path.join(root, "runtime", project + "-"));
const fixtures = path.join(tmp, "fixtures"),
  files = path.join(tmp, "runner");
const databasePassword = random(),
  redisPassword = random(),
  apiKey = "CAP" + random().slice(0, 16),
  apiSecret = random();
const services = {},
  streaks = {};
const summary = {
  profile,
  project,
  images,
  info,
  startedAt: new Date().toISOString(),
  resources: [],
  cleanup: {},
};
const abort = new AbortController();
const interrupt = () => abort.abort(new Error("Interrupted"));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, interrupt);
const { signal } = abort;
async function start(name, image, options, args = [], env = {}) {
  signal.throwIfAborted();
  const identifier = await docker(
    [
      "run",
      "-d",
      "--pull",
      "never",
      "--name",
      project + "-" + name,
      "--network",
      project,
      "--network-alias",
      name,
      "--label",
      label,
      "--pids-limit=2048",
      ...options,
      ...Object.keys(env).flatMap((key) => ["-e", key]),
      image,
      ...args,
    ],
    env,
  );
  assert.match(identifier, /^[a-f0-9]{64}$/);
  services[name] = identifier;
  return identifier;
}
async function prepare() {
  await mkdir(files);
  await mkdir(fixtures);
  for (const file of ["run-profile.mjs", "measurement.mjs", "signaling.mjs", "worker-exit.mjs"])
    await copyFile(
      path.join(root, "scripts/validation/capacity", file),
      path.join(files, file),
    );
  await run(
    "go",
    [
      "build",
      "-mod=readonly",
      "-trimpath",
      "-p",
      "2",
      "-o",
      path.join(files, "rtp-ramp"),
      "./ramp",
    ],
    {
      cwd: path.join(root, "scripts/validation/rtp-receiver"),
      env: {
        ...process.env,
        GOOS: "linux",
        GOARCH: arch,
        CGO_ENABLED: "0",
        GOWORK: "off",
      },
      signal,
      timeout: 300_000,
    },
  );
  const common = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-f",
    "lavfi",
    "-i",
  ];
  for (const args of [
    [
      "testsrc2=size=320x180:rate=15",
      "-t",
      "4",
      "-c:v",
      "libvpx",
      "-b:v",
      "128k",
      "-threads",
      "1",
      "-g",
      "15",
      "-an",
      "-f",
      "ivf",
      "video.ivf",
    ],
    [
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "4",
      "-c:a",
      "libopus",
      "-b:a",
      "16k",
      "-ac",
      "1",
      "-frame_duration",
      "20",
      "audio.ogg",
    ],
  ])
    await run("ffmpeg", [...common, ...args], {
      cwd: fixtures,
      signal,
      timeout: 30_000,
    });
  if (!tls) return;
  const openssl = (args) =>
    run("openssl", args, { cwd: tmp, signal, timeout: 10_000 });
  const req = ["req", "-new", "-newkey", "rsa:2048", "-nodes"];
  await openssl([
    ...req,
    "-x509",
    "-subj",
    "/CN=Temporary relay CA",
    "-days",
    "1",
    "-keyout",
    "ca.key",
    "-out",
    "fixtures/ca.crt",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
  ]);
  await openssl([
    ...req,
    "-subj",
    "/CN=turn.fixture.test",
    "-keyout",
    "turn.key",
    "-out",
    "turn.csr",
  ]);
  await writeFile(
    path.join(tmp, "relay.ext"),
    "subjectAltName=DNS:turn.fixture.test\nextendedKeyUsage=serverAuth\n",
  );
  await openssl([
    "x509",
    "-req",
    "-days",
    "1",
    "-in",
    "turn.csr",
    "-CA",
    "fixtures/ca.crt",
    "-CAkey",
    "ca.key",
    "-set_serial",
    "1",
    "-extfile",
    "relay.ext",
    "-out",
    "turn.crt",
  ]);
}
async function measure(pg) {
  const previous = summary.resources.at(-1);
  const row = { at: Date.now(), services: {} };
  for (const [name, id] of Object.entries(services))
    row.services[name] = sample(
      await counters(socket, id),
      previous?.services[name],
    );
  const output = await docker([
    "exec",
    pg,
    "sh",
    "-ec",
    "du -sk /var/lib/postgresql/data; du -sk /var/lib/postgresql/data/pg_wal",
  ]);
  [row.dataBytes, row.walBytes] = output
    .split("\n")
    .map((s) => Number(s.split(/\s/)[0]) * 1024);
  assert.ok(
    row.dataBytes >= row.walBytes && row.walBytes > 0,
    "Database storage guard unavailable",
  );
  summary.resources.push(row);
  return stopReason(row, streaks, cpuLimits);
}
async function removeAll(kind) {
  const owned = () =>
    docker([
      ...(kind === "container"
        ? ["ps", "-aq", "--no-trunc"]
        : [kind, "ls", "-q"]),
      "--filter",
      "label=" + label,
    ]);
  try {
    const ids = (await owned()).split("\n").filter(Boolean);
    if (ids.length)
      await docker([
        kind,
        "rm",
        ...(kind === "container" ? ["-f", "-v"] : []),
        ...ids,
      ]);
    return !(await owned());
  } catch {
    return false;
  }
}
try {
  await prepare();
  signal.throwIfAborted();
  await docker(["network", "create", "--internal", "--label", label, project]);
  const subnet = await docker([
    "network",
    "inspect",
    project,
    "--format",
    "{{(index .IPAM.Config 0).Subnet}}",
  ]);
  assert.match(subnet, /^\d+\.\d+\.\d+\.\d+\/(?:[1-9]|1\d|2[0-8])$/);
  // Only a user-defined subnet permits a fixed ICE address.
  await docker(["network", "rm", project]);
  await docker([
    "network",
    "create",
    "--internal",
    "--label",
    label,
    "--subnet",
    subnet,
    project,
  ]);
  const octets = subnet.split("/")[0].split(".").map(Number);
  octets[3] += 10;
  const ip = octets.join(".");
  const turn = tls
    ? [
        "turn:",
        "  enabled: true",
        "  domain: turn.fixture.test",
        "  tls_port: 443",
        "  udp_port: 0",
        "  cert_file: /turn.crt",
        "  key_file: /turn.key",
        "  relay_range_start: 19000",
        "  relay_range_end: 19063",
        "  ttl_seconds: 300",
        "  per_user_relay_allocation_limit: 4",
        "  allow_restricted_peer_cidrs: [" + ip + "/32]",
      ]
    : [];
  await writeFile(
    path.join(tmp, "livekit.yaml"),
    [
      "port: 7880",
      "bind_addresses: [0.0.0.0]",
      "rtc:",
      "  node_ip: " + ip,
      "  use_external_ip: false",
      "  advertise_internal_ip: true",
      "  tcp_port: 7881",
      "  udp_port: 7882",
      ...rtcBatchIO,
      "  enable_loopback_candidate: false",
      // LiveKit otherwise advertises its public STUN defaults on a TLS-only relay.
      ...(tls ? ['  stun_servers: ["127.0.0.1:3478"]'] : []),
      "redis:",
      "  address: redis:6379",
      "  password: " + JSON.stringify(redisPassword),
      "keys:",
      "  " + apiKey + ": " + JSON.stringify(apiSecret),
      ...turn,
      "logging:",
      "  level: warn",
      "  json: true",
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(tmp, "redis.conf"),
    "requirepass " +
      redisPassword +
      '\nsave ""\nappendonly no\nmaxmemory 96mb\nmaxmemory-policy noeviction\n',
  );
  await start(
    "redis",
    images.redis,
    [
      "--memory=128m",
      "--cpus=0.25",
      "--read-only",
      "--user",
      uid,
      "--tmpfs",
      "/data:rw,noexec,nosuid,size=32m",
      "-v",
      tmp + "/redis.conf:/redis.conf:ro",
    ],
    ["redis-server", "/redis.conf"],
  );
  await docker(["volume", "create", "--label", label, volume]);
  const pg = await start(
    "postgres",
    images.postgres,
    ["--memory=512m", "--cpus=0.5", "-v", volume + ":/var/lib/postgresql/data"],
    [],
    {
      POSTGRES_PASSWORD: databasePassword,
      POSTGRES_USER: "capacity",
      POSTGRES_DB: "covemeet_capacity_test",
    },
  );
  for (let attempt = 0; ; attempt++) {
    try {
      await docker([
        "exec",
        pg,
        "pg_isready",
        "-h",
        "127.0.0.1",
        "-U",
        "capacity",
        "-d",
        "covemeet_capacity_test",
      ]);
      break;
    } catch {
      if (attempt >= 30) throw new Error("PostgreSQL initialization timed out");
    }
    await delay(500, undefined, { signal });
  }
  const disk = await docker([
    "exec",
    pg,
    "df",
    "-Pk",
    "/var/lib/postgresql/data",
  ]);
  assert.ok(
    Number(disk.split("\n").at(-1).trim().split(/\s+/)[3]) * 1024 >=
      8 * 1024 ** 3,
    "Docker needs 8 GiB of free disk space",
  );
  const locked = [
    "--user",
    uid,
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt",
    "no-new-privileges:true",
  ];
  await start(
    "livekit",
    images.livekit,
    [
      ...locked,
      "--ip",
      ip,
      webinar ? "--memory=2560m" : "--memory=2g",
      "--cpus=" + cpuLimits.livekit,
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=64m",
      "-v",
      tmp + "/livekit.yaml:/etc/livekit.yaml:ro",
      ...(tls
        ? [
            "--network-alias",
            "turn.fixture.test",
            "-v",
            tmp + "/turn.crt:/turn.crt:ro",
            "-v",
            tmp + "/turn.key:/turn.key:ro",
          ]
        : []),
    ],
    ["--config", "/etc/livekit.yaml"],
    webinar ? { GOMEMLIMIT: "1472MiB", GOMAXPROCS: "3", GOGC: "70" } : {},
  );
  const runner = await start(
    "runner",
    images.app,
    [
      ...locked,
      webinar ? "--memory=3328m" : "--memory=2560m",
      "--cpus=" + cpuLimits.runner,
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=128m",
      "-v",
      files + ":/capacity:ro",
      "-v",
      fixtures + ":/fixtures:ro",
      "-v",
      results + ":/results",
    ],
    ["node", "--max-old-space-size=512", "/capacity/run-profile.mjs"],
    {
      DATABASE_URL:
        "postgres://capacity:" +
        databasePassword +
        "@postgres:5432/covemeet_capacity_test",
      LIVEKIT_URL: "http://livekit:7880",
      CAPACITY_PROFILE: profile,
      RECORDING_ENABLED: "false",
      SESSION_SECRET: random(),
      LIVEKIT_API_KEY: apiKey,
      LIVEKIT_API_SECRET: apiSecret,
      ...(tls
        ? {
            CAPACITY_TURN_URL: "turns:turn.fixture.test:443?transport=tcp",
            SSL_CERT_FILE: "/fixtures/ca.crt",
          }
        : {}),
    },
  );
  const deadline = Date.now() + (webinar ? 1_270_000 : 650_000);
  while (
    (await docker(["inspect", runner, "--format", "{{.State.Running}}"])) ===
    "true"
  ) {
    signal.throwIfAborted();
    const reason =
      Date.now() >= deadline ? "Time budget reached" : await measure(pg);
    if (reason) {
      summary.stop = reason;
      await docker(["stop", "--time", "25", runner], {}, 35000);
      break;
    }
    await delay(4000, undefined, { signal });
  }
  summary.runnerExit = Number(
    await docker(["inspect", runner, "--format", "{{.State.ExitCode}}"]),
  );
  const report = JSON.parse(
    await readFile(path.join(results, "report.json"), "utf8"),
  );
  summary.lastPassed = report.stages.at(-1)?.totalPeers ?? 0;
  summary.status = report.status;
  assert.ok(
    !summary.stop &&
      summary.runnerExit === 0 &&
      summary.status === "passed" &&
      summary.lastPassed === profiles[profile] &&
      Object.keys(report.cleanup).length &&
      Object.values(report.cleanup).every(Boolean),
    summary.stop || "Capacity validation failed",
  );
} catch (error) {
  summary.status = "failed";
  summary.error = error.message.split("\n")[0].slice(0, 230);
  process.exitCode = 1;
} finally {
  if (services.livekit) {
    try {
      const { stdout, stderr } = await run(
        "docker",
        ["logs", "--tail", "512", services.livekit],
        { env: dockerEnv, timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
      );
      summary.forwardingWarnings = forwardingWarnings(stdout + "\n" + stderr);
    } catch {
      summary.forwardingWarnings = null;
    }
  }
  for (const kind of ["container", "network", "volume"])
    summary.cleanup[kind] = await removeAll(kind);
  await rm(tmp, { recursive: true, force: true });
  summary.finishedAt = new Date().toISOString();
  if (!Object.values(summary.cleanup).every(Boolean)) process.exitCode = 1;
  await writeFile(
    path.join(results, "summary.json"),
    JSON.stringify(summary, null, 2) + "\n",
  );
  console.log(
    JSON.stringify({
      results,
      status: summary.status,
      lastPassed: summary.lastPassed,
      error: summary.error,
      cleanup: summary.cleanup,
    }),
  );
}
