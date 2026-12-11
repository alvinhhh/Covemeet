// Exercise the production services using fresh projects, only loopback HTTPS
// and a temporary container CA. No deployment env file or data is mounted.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv, promisify } from "node:util";

const run = promisify(execFile);
const app = process.env.COVEMEET_APP_IMAGE;
const livekit = process.env.COVEMEET_LIVEKIT_IMAGE;
for (const image of [app, livekit])
  assert.match(
    image ?? "",
    /^sha256:[a-f0-9]{64}$/,
    "Supply local image IDs for COVEMEET_APP_IMAGE and COVEMEET_LIVEKIT_IMAGE.",
  );
const env = Object.fromEntries(
  ["PATH", "HOME", "TMPDIR", "LANG", "DOCKER_CONFIG"]
    .filter((k) => process.env[k])
    .map((k) => [k, process.env[k]]),
);
process.umask(0o077);
const temp = await mkdtemp(join(tmpdir(), "covemeet-recovery-"));
const root = join(temp, "source");
const backup = join(temp, "backup");
const name = "covemeet-recovery-" + randomBytes(6).toString("hex");
const primary = name + "-a",
  recovered = name + "-b";
const created = new Set();
const site = "https://meet.example.test";
const portal = "https://portal.example.test";
let stage = "initialize";
const check = (message) => {
  console.log("PASS " + message);
};
async function execute(bin, args, timeout = 90000) {
  try {
    return (await run(bin, args, { cwd: root, env, timeout, maxBuffer: 2 ** 20 })).stdout.trim();
  } catch (error) {
    // Commands and raw service output may contain credentials.
    const detail = String(error.stderr ?? "")
      .split("\n")
      .find((line) =>
        /^(?:Start only|Stop app|Backup |Restore |The backup|Docker command failed|Recordings archive|Invalid recordings archive|Unsupported recordings archive|Could not resolve)/.test(
          line,
        ),
      );
    const operation = args.find((v) =>
      ["up", "port", "exec", "ps", "start", "stop", "backup", "restore"].includes(v),
    );
    throw new Error(
      [bin, operation, "exit", error.code ?? error.signal, detail?.slice(0, 180)]
        .filter(Boolean)
        .join(" "),
    );
  }
}
const node = (...args) => execute(process.execPath, args);
const docker = (...args) => execute("docker", args);
const compose = (project, ...args) =>
  docker(
    "compose",
    "-p",
    project,
    "--env-file",
    ".env",
    "-f",
    "infra/compose.production.yaml",
    "-f",
    "infra/compose.edge.yaml",
    "-f",
    "infra/test.yaml",
    ...args,
  );
const sql = (project, statement) =>
  compose(
    project,
    "exec",
    "-T",
    "postgres",
    "psql",
    "-XAtq",
    "-U",
    "meeting",
    "-d",
    "meeting",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    statement,
  );
async function resources(project) {
  const filter = ["--filter", "label=com.docker.compose.project=" + project];
  const found = await Promise.all([
    docker("ps", "-aq", ...filter),
    docker("network", "ls", "-q", ...filter),
    docker("volume", "ls", "-q", ...filter),
  ]);
  return found.some(Boolean);
}
async function down(project) {
  await compose(project, "down", "--volumes", "--timeout", "8");
  assert.equal(await resources(project), false);
  created.delete(project);
}
async function up(project, ...services) {
  if (!created.has(project)) {
    assert.equal(await resources(project), false);
    const config = JSON.parse(await compose(project, "config", "--format", "json"));
    assert.equal(config.name, project);
    assert.equal(config.services.app.image, app);
    assert.equal(config.services.livekit.image, livekit);
    assert.equal(config.services.app.environment.EDITION, "self-hosted");
    assert.equal(
      config.services.app.environment.TRUST_PROXY,
      config.services.edge.networks.ingress.ipv4_address,
    );
    assert.notEqual(
      config.services.app.networks.ingress.ipv4_address,
      config.services.app.environment.TRUST_PROXY,
    );
    for (const [service, spec] of Object.entries(config.services)) {
      assert.equal((spec.ports ?? []).length, service === "edge" ? 1 : 0);
      for (const port of spec.ports ?? []) assert.equal(port.host_ip, "127.0.0.1");
    }
    for (const volume of Object.values(config.volumes))
      assert(!volume.external && volume.name.startsWith(project + "_"));
    created.add(project);
  }
  try {
    await compose(
      project,
      "up",
      "-d",
      "--wait",
      "--wait-timeout",
      "60",
      "--no-build",
      "--pull",
      "never",
      ...services,
    );
  } catch (error) {
    console.error(
      await compose(
        project,
        "ps",
        "--all",
        "--format",
        "{{.Service}} {{.State}} {{.Health}} {{.ExitCode}}",
      ),
    );
    throw error;
  }
}
async function client(project) {
  const binding = await compose(project, "port", "edge", "443");
  assert.match(binding, /^127\.0\.0\.1:\d+$/);
  const port = Number(binding.split(":")[1]);
  const ca = await compose(
    project,
    "exec",
    "-T",
    "edge",
    "sh",
    "-euc",
    "for i in $(seq 1 20); do if test -s /data/caddy/pki/authorities/local/root.crt; then cat /data/caddy/pki/authorities/local/root.crt; exit 0; fi; sleep 0.5; done; exit 1",
  );
  return (path, origin = site, body) =>
    new Promise((resolve, reject) => {
      const host = new URL(origin).hostname;
      const headers = { Host: host };
      if (body)
        Object.assign(headers, {
          Origin: origin,
          "Content-Type": "application/json",
          "X-Requested-With": "MeetingPlatform",
        });
      const request = httpsRequest(
        {
          hostname: "127.0.0.1",
          servername: host,
          port,
          path,
          ca,
          agent: false,
          method: body ? "POST" : "GET",
          minVersion: "TLSv1.3",
          headers,
          signal: AbortSignal.timeout(8000),
        },
        async (response) => {
          try {
            let text = "";
            for await (const chunk of response) text += chunk;
            resolve({
              status: response.statusCode,
              headers: response.headers,
              data: response.headers["content-type"]?.includes("application/json")
                ? JSON.parse(text)
                : text,
            });
          } catch (error) {
            reject(error);
          }
        },
      );
      request.on("error", reject);
      request.end(body ? JSON.stringify(body) : undefined);
    });
}

const recording = String.raw`
  import { LocalKeyProvider, encryptRecording, decryptRecordingToStream } from '@meeting-platform/recording';
  import { writeFile } from 'node:fs/promises';
  import { readFileSync } from 'node:fs';
  import pg from 'pg';
  import assert from 'node:assert/strict';
  const provider = new LocalKeyProvider({
    keyId: process.env.RECORDING_KEK_ID, key: Buffer.from(process.env.RECORDING_KEK, 'base64')
  });
  const context = { tenantId: 'installation', meetingId: 'fixture', recordingId: 'recovery' };
  const output = '/recordings/encrypted/recovery.mprec';
  const bytes = Buffer.alloc(1048589, 0x3d);
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: {
    ca: readFileSync(process.env.DATABASE_CA_FILE, 'utf8'), rejectUnauthorized: true } });
  await db.connect();
  if (process.argv[1] === 'seed') {
    const raw = '/recordings/raw/recovery.mp4';
    await writeFile(raw, bytes, { mode: 0o600 });
    const metadata = await encryptRecording(raw, output, context, provider);
    await db.query("INSERT INTO settings(id,data) VALUES ('recovery-check',$1)", [metadata]);
  } else {
    const { rows } = await db.query("SELECT data FROM settings WHERE id='recovery-check'");
    let offset = 0;
    for await (const part of await decryptRecordingToStream(output, rows[0].data, context, provider)) {
      assert(bytes.subarray(offset, offset + part.length).equals(part));
      offset += part.length;
    }
    assert.equal(offset, bytes.length);
    assert.throws(() => readFileSync('/recordings/raw/recovery.mp4'), { code: 'ENOENT' });
  }
  await db.end();
`;
const record = (project, action) =>
  compose(project, "exec", "-T", "app", "node", "--input-type=module", "-e", recording, action);

try {
  await mkdir(root);
  const endpoint = await docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}");
  assert.match(endpoint, /^(unix:\/\/\/|npipe:\/\/)/, "Recovery tests require a local Docker socket");
  for (const file of [
    ".env.example",
    "scripts/bootstrap.mjs",
    "scripts/production.mjs",
    "scripts/backup.mjs",
    "infra/compose.production.yaml",
    "infra/compose.edge.yaml",
    "infra/Caddyfile.example",
    "infra/postgres-start.sh",
    "infra/postgres-init.sql",
    "infra/postgres.production.hba",
  ])
    await cp(new URL("../" + file, import.meta.url), join(root, file));
  await node(
    "scripts/bootstrap.mjs",
    "--production",
    "--site",
    site,
    "--portal",
    portal,
    "--media-ip",
    "192.0.2.17",
  );
  const values = parseEnv(await readFile(join(root, ".env"), "utf8"));
  await writeFile(
    join(root, ".env"),
    "\nCOVEMEET_APP_IMAGE=" + app + "\nCOVEMEET_LIVEKIT_IMAGE=" + livekit + "\n",
    { flag: "a" },
  );
  const caddy = join(root, "infra/Caddyfile.example");
  await writeFile(
    caddy,
    (await readFile(caddy, "utf8")).replace(
      "admin off",
      "admin off\n  skip_install_trust\n  local_certs",
    ),
  );
  await writeFile(
    join(root, "infra/test.yaml"),
    [
      "services:",
      "  edge:",
      '    ports: !override ["127.0.0.1::443/tcp"]',
      "  livekit:",
      "    ports: !reset []",
      "networks:",
      "  default:",
      "    internal: true",
      "",
    ].join("\n"),
  );
  stage = "start production services";
  await up(primary);
  stage = "edge TLS initialization";
  const api = await client(primary);
  stage = "edge HTTPS and database permissions";
  const ready = await api("/api/ready");
  assert.equal(ready.status, 200);
  assert.deepEqual(ready.data, { ok: true, checks: { database: "ok", meetingServer: "ok" } });
  assert.match(ready.headers["strict-transport-security"], /max-age=/);
  assert.equal((await api("/api/internal/phone/calls")).status, 404);
  assert.equal((await api("/api/config", portal)).data.meetingOrigin, site);
  assert.equal((await api("/", portal)).status, 200);
  assert.equal(await sql(primary, "SELECT rolsuper FROM pg_roles WHERE rolname=current_user"), "f");
  assert.equal(
    await sql(
      primary,
      "SELECT count(*)>0 FROM pg_stat_ssl JOIN pg_stat_activity USING(pid) WHERE ssl AND usename='meeting'",
    ),
    "t",
  );
  check("verified HTTPS on both names, private internal routes, unprivileged database user and TLS");
  stage = "create schedule and recording";
  const schedule = await api("/api/schedules", portal, {
    title: "Recovery test",
    hostName: "Operator",
    mode: "meeting",
    password: randomBytes(24).toString("hex"),
    creationKey: values.CREATION_KEY,
    timeZone: "UTC",
    startsAt: new Date().toISOString(),
    endsAt: new Date(Date.now() + 3600000).toISOString(),
  });
  assert.equal(schedule.status, 200);
  const path = "/api/schedules/" + schedule.data.schedule.id;
  const organizer = new URL(schedule.data.organizerUrl);
  assert.equal(organizer.origin, portal);
  assert.equal(new URL(schedule.data.schedule.guestUrl).origin, site);
  await record(primary, "seed");
  const transfer = (project, command) =>
    node("scripts/backup.mjs", command, backup, "--project", project);
  await assert.rejects(transfer(primary, "backup"), /Stop app and egress/);
  check("stored a real schedule, encrypted a multi-chunk recording fixture, refused a live backup");
  const appId = await compose(primary, "ps", "-q", "app");
  for (const [service, key] of [
    ["postgres", "database"],
    ["livekit", "meetingServer"],
    ["redis", "meetingServer"],
  ]) {
    stage = "dependency outage " + service;
    await compose(primary, "stop", "-t", "5", service);
    await delay(1050);
    const failure = await api("/api/ready");
    assert.equal(failure.status, 503);
    assert.equal(failure.data.checks[key], "unavailable");
    assert.equal((await api("/api/health")).status, 200);
    await compose(primary, "start", service);
    // Wait for a transition, with a hard deadline independent of Docker's health interval.
    const deadline = Date.now() + 45000;
    let status;
    do {
      await delay(1500);
      status = (await api("/api/ready")).status;
    } while (status === 503 && Date.now() < deadline);
    assert.equal(status, 200);
    assert.equal((await api(path)).data.schedule.title, "Recovery test");
    assert.equal(await compose(primary, "ps", "-q", "app"), appId);
    assert.equal(await docker("inspect", "--format", "{{.RestartCount}}", appId), "0");
    check(service + " outage, service recovery and meeting API continuity without an app restart");
  }
  stage = "cold backup";
  await compose(primary, "stop", "app");
  await transfer(primary, "backup");
  await assert.rejects(transfer(primary, "restore"), /empty target database/);
  await down(primary);
  check("validated cold backup and refused to overwrite a populated database");
  stage = "restore fresh project";
  await up(recovered, "postgres");
  await transfer(recovered, "restore");
  await up(recovered);
  const restored = await client(recovered);
  assert.equal((await restored(path)).data.schedule.title, "Recovery test");
  const session = await restored(path + "/organizer-session", portal, {
    capability: organizer.hash.slice(1),
  });
  assert.equal(session.status, 200);
  assert.equal(session.data.schedule.canStart, true);
  await record(recovered, "verify");
  check(
    "fresh volumes restored, organizer access and every decrypted byte verified, raw spool excluded",
  );
} catch (error) {
  console.error("FAIL " + stage, error.message);
  for (const project of created) {
    const logs = await compose(project, "logs", "--no-color", "--tail", "24").catch(() => "");
    const hints = [
      "permission denied",
      "could not open",
      "connection refused",
      "authentication failed",
      "syntax error",
      "cannot find module",
      "unhealthy",
      "config file",
      "certificate",
      "invalid config",
      "no such file",
      "fatal",
      "startup",
      "read-only file system",
      "no route to host",
      "listening",
    ];
    for (const service of ["postgres", "redis", "app", "livekit", "edge"]) {
      const messages = logs
        .split("\n")
        .filter((line) => line.startsWith(service + "-"))
        .join("\n")
        .toLowerCase();
      console.error(service, hints.filter((hint) => messages.includes(hint)).join(", "));
    }
  }
  process.exitCode = 1;
} finally {
  for (const project of [...created]) {
    try {
      await down(project);
    } catch {
      console.error("Check cleanup of " + project + " in " + root);
      process.exitCode = 1;
    }
  }
  if (!created.size) await rm(temp, { recursive: true, force: true });
}
