import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { constants } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

process.umask(0o077);
assert.equal(
  process.argv.length,
  2,
  "Usage: node scripts/browser-transport-test.mjs",
);
const root = fileURLToPath(new URL("..", import.meta.url)),
  run = promisify(execFile);
const images = {
  core: process.env.BROWSER_TRANSPORT_IMAGE,
  livekit: process.env.BROWSER_TRANSPORT_LIVEKIT_IMAGE,
  postgres: process.env.BROWSER_TRANSPORT_POSTGRES_IMAGE,
};
for (const [service, image] of Object.entries(images))
  assert.match(
    image || "",
    /^sha256:[a-f0-9]{64}$/,
    `Supply ${service}'s immutable local image ID`,
  );
const { engine, executable: browser } = await import(
  "./validation/test-browser.mjs"
);
assert.ok(
  ["chromium", "firefox"].includes(engine),
  "Browser transport requires chromium or firefox",
);
assert.ok(
  browser && path.isAbsolute(browser),
  "BROWSER_EXECUTABLE must be an installed browser's absolute path",
);
await access(browser, constants.X_OK);
await access(
  path.join(
    root,
    "scripts/validation/node_modules/playwright-core/package.json",
  ),
);
const dockerEnv = { ...process.env };
for (const name of Object.keys(dockerEnv))
  if (
    name.startsWith("BROWSER_TRANSPORT_") ||
    ["DEBUG", "PWDEBUG"].includes(name)
  )
    delete dockerEnv[name];
async function docker(args, timeout = 10000) {
  return (
    await run("docker", args, {
      cwd: root,
      env: dockerEnv,
      timeout,
      maxBuffer: 1024 * 1024,
    })
  ).stdout.trim();
}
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
assert.match(
  endpoint,
  /^(unix:\/\/\/|npipe:\/\/)/,
  "Use a local Docker socket, not a remote daemon",
);
for (const image of Object.values(images))
  assert.equal(
    await docker(["image", "inspect", "--format", "{{.Id}}", image]),
    image,
  );

const tcp = createServer(),
  udp = createSocket("udp4");
await new Promise((resolve, reject) => {
  tcp.once("error", reject);
  tcp.listen(0, "127.0.0.1", resolve);
});
try {
  await new Promise((resolve, reject) => {
    udp.once("error", reject);
    udp.bind(0, "127.0.0.1", resolve);
  });
} catch (error) {
  tcp.close();
  throw error;
}
const apiPort = tcp.address().port,
  turnPort = udp.address().port;
await new Promise((resolve) => tcp.close(resolve));
await new Promise((resolve) => udp.close(resolve));

const project = `covemeet-browser-transport-${randomBytes(6).toString("hex")}`;
await mkdir(path.join(root, "runtime"), { recursive: true });
const directory = await mkdtemp(path.join(root, "runtime/browser-transport-"));
assert.equal((await stat(directory)).mode & 0o777, 0o700);
const results = path.join(root, "test-results/browser-transport", project);
await mkdir(results, { recursive: true, mode: 0o700 });
const save = (file, value) =>
  writeFile(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
const secret = () => randomBytes(32).toString("hex");
const creationKey = secret(),
  livekitKey = randomBytes(12).toString("hex"),
  livekitSecret = secret();
const values = {
  CORE_IMAGE: images.core,
  LIVEKIT_IMAGE: images.livekit,
  POSTGRES_IMAGE: images.postgres,
  FIXTURE_DIRECTORY: directory,
  API_PORT: apiPort,
  TURN_PORT: turnPort,
  DB_PASSWORD: secret(),
  SESSION_SECRET: secret(),
  CREATION_KEY: creationKey,
  LIVEKIT_KEY: livekitKey,
  LIVEKIT_SECRET: livekitSecret,
};
function redact(error) {
  let text = String(error?.message ?? error);
  for (const name of [
    "DB_PASSWORD",
    "SESSION_SECRET",
    "CREATION_KEY",
    "LIVEKIT_KEY",
    "LIVEKIT_SECRET",
  ])
    text = text.split(values[name]).join("[redacted]");
  return text
    .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/g, "[fixture URL]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted token]")
    .slice(0, 12000);
}
const envFile = path.join(directory, "fixture.env");
await writeFile(
  envFile,
  Object.entries(values)
    .map(([name, value]) => `BROWSER_TRANSPORT_${name}=${value}`)
    .join("\n") + "\n",
  { mode: 0o600 },
);
await writeFile(
  path.join(directory, "livekit.yaml"),
  `port: 7880
bind_addresses: [0.0.0.0]
rtc:
  tcp_port: 17881
  udp_port: 17882
  node_ip: 127.0.0.1
  use_external_ip: false
  advertise_internal_ip: true
  enable_loopback_candidate: true
  # The relay and SFU share a container. TURN permits only this peer address.
  ips:
    includes: [127.0.0.1/32]
keys:
  ${livekitKey}: ${livekitSecret}
turn:
  enabled: true
  udp_port: ${turnPort}
  tls_port: 0
  relay_range_start: 19000
  relay_range_end: 19063
  ttl_seconds: 300
  per_user_relay_allocation_limit: 4
  allow_restricted_peer_cidrs: [127.0.0.1/32]
logging:
  level: error
`,
  { mode: 0o600 },
);
// Container root has no DAC override; only this file is shared from its private parent.
await chmod(path.join(directory, "livekit.yaml"), 0o444);
const fixture = path.join(directory, "fixture.json");
await save(fixture, {
  project,
  base: `http://127.0.0.1:${apiPort}/`,
  turnPort,
  creationKey,
  engine,
  browser,
  output: results,
});
const sourceHashes = Object.fromEntries(
  await Promise.all(
    [
      "scripts/browser-transport-test.mjs",
      "scripts/validation/browser-transport.mjs",
      "scripts/validation/test-browser.mjs",
      "infra/compose.browser-transport-test.yaml",
    ].map(async (file) => [
      file,
      createHash("sha256")
        .update(await readFile(path.join(root, file)))
        .digest("hex"),
    ]),
  ),
);
const owner = {
  project,
  engine,
  images,
  sourceHashes,
  ports: { apiTcp: apiPort, turnUdp: turnPort },
  createdAt: new Date().toISOString(),
};
await save(path.join(directory, "owner.json"), owner);
await save(path.join(results, "owner.json"), owner);
const compose = [
  "compose",
  "--project-name",
  project,
  "--env-file",
  envFile,
  "-f",
  path.join(root, "infra/compose.browser-transport-test.yaml"),
];
async function resources() {
  return Promise.all([
    docker([
      "ps",
      "-aq",
      "--filter",
      `label=com.docker.compose.project=${project}`,
    ]),
    docker([
      "network",
      "ls",
      "-q",
      "--filter",
      `label=com.docker.compose.project=${project}`,
    ]),
    docker([
      "volume",
      "ls",
      "-q",
      "--filter",
      `label=com.docker.compose.project=${project}`,
    ]),
  ]);
}
let attempted = false,
  startupComplete = false,
  passed = false,
  gone = false,
  failure;
const started = Date.now();
try {
  assert.deepEqual(await resources(), ["", "", ""]);
  attempted = true;
  await docker(
    [
      ...compose,
      "up",
      "-d",
      "--wait",
      "--wait-timeout",
      "90",
      "--no-build",
      "--pull",
      "never",
    ],
    100000,
  );
  const ids = (await docker([...compose, "ps", "-q"])).split("\n");
  assert.equal(ids.length, 3);
  const containers = (
    await docker(["inspect", "--format", "{{json .}}", ...ids])
  )
    .split("\n")
    .map((line) => JSON.parse(line));
  const guards = containers.map((item) => {
    const host = item.HostConfig,
      service = item.Config.Labels["com.docker.compose.service"];
    assert.equal(item.Image, images[service]);
    assert.equal(host.Privileged, false);
    assert.equal((host.Devices || []).length, 0);
    assert.ok(item.Mounts.every((mount) => mount.Type !== "volume"));
    return {
      service,
      image: item.Image,
      memory: host.Memory,
      nanoCpus: host.NanoCpus,
      readOnly: host.ReadonlyRootfs,
      capDrop: host.CapDrop,
      securityOpt: host.SecurityOpt,
      bindings: host.PortBindings || {},
    };
  });
  const bindings = Object.assign({}, ...guards.map((guard) => guard.bindings));
  assert.deepEqual(bindings, {
    "4100/tcp": [{ HostIp: "127.0.0.1", HostPort: String(apiPort) }],
    [`${turnPort}/udp`]: [{ HostIp: "127.0.0.1", HostPort: String(turnPort) }],
  });
  await save(path.join(results, "guards.json"), guards);
  const config = await fetch(`http://127.0.0.1:${apiPort}/api/config`, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  }).then((response) => response.json());
  assert.equal(config.edition, "self-hosted");
  assert.equal(config.meetingOrigin, `http://127.0.0.1:${apiPort}`);
  startupComplete = true;
  let output;
  try {
    output = await run(
      process.execPath,
      ["scripts/validation/browser-transport.mjs"],
      {
        cwd: root,
        timeout: 240000,
        maxBuffer: 1024 * 1024,
        env: {
          ...dockerEnv,
          BROWSER_TRANSPORT_FIXTURE: fixture,
          BROWSER_ENGINE: engine,
          BROWSER_EXECUTABLE: browser,
        },
      },
    );
  } catch (error) {
    output = error;
    throw new Error(
      "Browser transport validation failed; see browser.log and browser-result.json",
    );
  } finally {
    if (output)
      await writeFile(
        path.join(results, "browser.log"),
        redact((output.stdout || "") + (output.stderr || "")),
        { mode: 0o600 },
      );
  }
  passed = true;
} catch (error) {
  failure = redact(error);
} finally {
  if (attempted) {
    if (!passed) {
      try {
        const id = await docker([...compose, "ps", "--all", "-q", "livekit"]);
        assert.match(id, /^[a-f0-9]{64}$/);
        let logs;
        try {
          logs = await run("docker", ["logs", "--tail", "60", id], {
            env: dockerEnv,
            timeout: 5000,
            maxBuffer: 65536,
          });
        } catch (error) {
          logs = error;
        }
        const evidence = startupComplete ? "transport-error.json" : "startup.json";
        await save(path.join(results, evidence), {
          error: failure,
          livekitLog: redact((logs.stdout || "") + (logs.stderr || "")),
        });
      } catch {
        /* Keep the ownership journal even if diagnostics fail. */
      }
    }
    try {
      await docker(
        [...compose, "down", "--volumes", "--remove-orphans"],
        65000,
      );
    } catch {
      /* Verify only this project's resources below. */
    }
  }
  try {
    gone = (await resources()).every((value) => value === "");
  } catch {
    gone = false;
  }
  await save(path.join(results, "result.json"), {
    ...owner,
    passed: passed && gone,
    cleanupConfirmed: gone,
    elapsedMs: Date.now() - started,
    ...(failure ? { failure } : {}),
  });
  if (gone) await rm(directory, { recursive: true });
  else
    failure = `Fixture cleanup is unconfirmed; recover only the project in ${path.join(directory, "owner.json")}`;
}
console.log(`Browser transport evidence: ${results}`);
if (failure) throw new Error(failure);
