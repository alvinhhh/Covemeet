// Exercise the production services using fresh projects, only loopback HTTPS
// and a temporary container CA. No deployment env file or data is mounted.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { SignalResponse } from "@livekit/protocol";
import { WebSocket } from "ws";
import { cp, mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv, promisify } from "node:util";

const run = promisify(execFile);
const app = process.env.COVEMEET_APP_IMAGE;
const livekit = process.env.COVEMEET_LIVEKIT_IMAGE;
const sidecars = {
  postgres: process.env.COVEMEET_POSTGRES_IMAGE,
  redis: process.env.COVEMEET_REDIS_IMAGE,
  edge: process.env.COVEMEET_CADDY_IMAGE,
};
for (const image of Object.values(sidecars))
  if (image !== undefined)
    assert.match(image, /^sha256:[a-f0-9]{64}$/,
      "Supply local image IDs for explicit PostgreSQL, Redis and Caddy overrides.");
for (const image of [app, livekit])
  assert.match(
    image ?? "",
    /^sha256:[a-f0-9]{64}$/,
    "Supply local image IDs for COVEMEET_APP_IMAGE and COVEMEET_LIVEKIT_IMAGE.",
  );
const previousSettings = {
  postgres: "COVEMEET_PREVIOUS_POSTGRES_IMAGE",
  redis: "COVEMEET_PREVIOUS_REDIS_IMAGE",
  edge: "COVEMEET_PREVIOUS_CADDY_IMAGE",
};
const previous = Object.values(previousSettings).some((key) => process.env[key] !== undefined)
  ? Object.fromEntries(Object.entries(previousSettings).map(([service, key]) => {
      assert.match(process.env[key] ?? "", /^sha256:[a-f0-9]{64}$/,
        "Supply all three COVEMEET_PREVIOUS_*_IMAGE values as local image IDs.");
      return [service, process.env[key]];
    }))
  : null;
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
    ...(previous ? ["-f", "infra/upgrade.yaml"] : []),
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
    for (const [service, image] of Object.entries(sidecars))
      if (image !== undefined)
        assert.equal(config.services[service].image,
          previous && project === primary ? previous[service] : image);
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
async function upgradeOverlay(images) {
  const temporary = join(root, "infra/upgrade.next.yaml");
  const contents = Object.keys(images).length
    ? "services:\n" + Object.entries(images).map(([service, image]) =>
        `  ${service}:\n    image: ${JSON.stringify(image)}\n`).join("")
    : "services: {}\n";
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, join(root, "infra/upgrade.yaml"));
}
async function deploymentState(project) {
  const images = {}, volumes = {};
  const persistent = {
    postgres: ["/var/lib/postgresql/data"],
    app: ["/recordings/encrypted"],
    edge: ["/data", "/config"],
  };
  for (const service of ["postgres", "redis", "app", "edge"]) {
    const id = await compose(project, "ps", "-q", service);
    const state = JSON.parse(await docker("inspect", "--format",
      '{"image":{{json .Image}},"mounts":{{json .Mounts}}}', id));
    images[service] = state.image;
    for (const destination of persistent[service] ?? []) {
      const mount = state.mounts.find((m) => m.Destination === destination);
      assert.equal(mount?.Type, "volume");
      assert.ok(mount.Name.startsWith(project + "_"));
      volumes[service + destination] = mount.Name;
    }
  }
  return { images, volumes };
}
const certificates = (project) => compose(project, "exec", "-T", "edge", "cat",
  "/data/caddy/pki/authorities/local/root.crt",
  ...[site, portal].map((origin) => {
    const host = new URL(origin).hostname;
    return `/data/caddy/certificates/local/${host}/${host}.crt`;
  }));
async function upgrade(project, targets, path, organizer) {
  const before = await deploymentState(project), certs = await certificates(project);
  for (const [service, image] of Object.entries(previous))
    assert.equal(before.images[service], image);
  await compose(project, "stop", "--timeout", "30", "edge", "app", "livekit", "redis", "postgres");
  await upgradeOverlay(targets);
  await up(project);
  const after = await deploymentState(project);
  assert.deepEqual(after.volumes, before.volumes);
  assert.equal(after.images.app, app);
  for (const [service, image] of Object.entries(targets))
    assert.equal(after.images[service], image);
  assert.equal(await certificates(project), certs);
  const api = await client(project);
  for (const origin of [site, portal]) {
    assert.equal((await api("/api/ready", origin)).status, 200);
    assert.equal((await api("/api/internal/phone/calls", origin)).status, 404);
  }
  assert.equal((await api(path)).data.schedule.title, "Recovery test");
  const session = await api(path + "/organizer-session", portal, {
    capability: organizer.hash.slice(1),
  });
  sessionCookie(session, "mp_schedule_" + session.data.schedule.id);
  await record(project, "verify-upgrade");
  check("previous images upgraded on the same volumes; authenticated data, role, recording and HTTPS preserved");
  return api;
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
    // The CA is created before the leaf certificates. Wait for both SNI names
    // before making the first TLS connection, even on a busy test machine.
    `for i in $(seq 1 60); do
       root=/data/caddy/pki/authorities/local/root.crt
       ready=1
       for host do
         path=/data/caddy/certificates/local/$host/$host
         if ! test -s "$path.crt" || ! test -s "$path.key"; then ready=0; fi
       done
       if test "$ready" = 1 && test -s "$root"; then cat "$root"; exit 0; fi
       sleep 0.5
     done
     exit 1`,
    "wait-for-certificates",
    new URL(site).hostname,
    new URL(portal).hostname,
  );
  const api = (path, origin = site, body, cookie) =>
    new Promise((resolve, reject) => {
      const host = new URL(origin).hostname;
      const headers = { Host: host };
      if (cookie) headers.Cookie = cookie;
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
  api.connect = (grant, cookie, revoked = false) => connect(port, ca, grant, cookie, revoked);
  return api;
}

function sessionCookie(response, name) {
  assert.equal(response.status, 200);
  const raw = response.headers["set-cookie"]?.find((line) => line.startsWith(name + "="));
  assert.ok(raw, "Missing session cookie");
  for (const flag of ["Secure", "HttpOnly", "SameSite=Strict"])
    assert.ok(raw.split(/;\s*/).includes(flag), "Missing cookie attribute: " + flag);
  return raw.split(";")[0];
}

async function connect(port, ca, grant, cookie, revoked) {
  assert.equal(grant.url, site.replace(/^https/, "wss"));
  const host = new URL(site).hostname;
  const url = new URL(`wss://127.0.0.1:${port}/rtc?protocol=15&sdk=js&auto_subscribe=1`);
  url.searchParams.set("access_token", grant.token);
  const socket = new WebSocket(url, {
    ca, servername: host, origin: site, headers: { Host: host, Cookie: cookie },
    minVersion: "TLSv1.3", handshakeTimeout: 8000, maxPayload: 1024 * 1024,
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No LiveKit join response")), 12000);
      socket.once("unexpected-response", (_request, response) => {
        clearTimeout(timer);
        response.resume();
        if (revoked && response.statusCode === 403) return resolve();
        reject(new Error("Unexpected signaling HTTP status " + response.statusCode));
      });
      socket.once("open", () => {
        if (revoked) reject(new Error("Revoked session upgraded to WebSocket"));
      });
      socket.once("error", () => reject(new Error("Signaling connection failed")));
      socket.once("close", () => {
        clearTimeout(timer);
        reject(new Error("Signaling closed before join"));
      });
      socket.on("message", (data, binary) => {
        try {
          const response = binary
            ? SignalResponse.fromBinary(data)
            : SignalResponse.fromJsonString(data.toString());
          if (response.message.case !== "join") return;
          assert.ok(grant.mediaIdentity && response.message.value.participant?.identity === grant.mediaIdentity);
          clearTimeout(timer);
          resolve();
        } catch {
          reject(new Error("Invalid LiveKit join response"));
        }
      });
    });
  } finally {
    socket.terminate();
  }
}

async function startRestoredMeeting(api, path, session, password) {
  const schedule = session.data.schedule;
  const organizer = sessionCookie(session, "mp_schedule_" + schedule.id);
  const start = await api(path + "/start", portal, {
    expectedRevision: schedule.revision, requestId: randomUUID(),
  }, organizer);
  assert.equal(start.status, 200);
  const entry = new URL(start.data.hostUrl);
  assert.equal(entry.origin, site);
  assert.match(entry.pathname, /^\/host\/[A-Z0-9]+$/);
  const code = entry.pathname.split("/")[2];
  const room = "/api/meetings/" + code;
  const host = sessionCookie(await api(room + "/host", site, {
    token: entry.hash.slice(1),
  }), "mp_" + code);
  const joined = await api(room + "/join", site, { name: "Guest", password });
  const guest = sessionCookie(joined, "mp_" + code);
  assert.ok(guest !== host);
  assert.equal((await api(room + "/media", site, {}, guest)).status, 403);
  const action = room + "/participants/" + joined.data.participantId + "/action";
  assert.equal((await api(action, site, { action: "admit" }, host)).status, 200);
  const media = await api(room + "/media", site, {}, guest);
  assert.equal(media.status, 200);
  await api.connect(media.data, guest);
  check("restored organizer admitted a waiting guest and joined LiveKit over WSS");
  stage = "kick and restart the app";
  assert.equal((await api(action, site, { action: "kick" }, host)).status, 200);
  const appId = await compose(recovered, "ps", "-q", "app");
  const startedAt = () => docker("inspect", "--format", "{{.State.StartedAt}}", appId);
  const before = await startedAt();
  await compose(recovered, "restart", "-t", "8", "app");
  assert.notEqual(await startedAt(), before);
  const deadline = Date.now() + 45000;
  let ready;
  do {
    await delay(1000);
    ready = await api("/api/ready");
  } while ([502, 503].includes(ready.status) && Date.now() < deadline);
  assert.equal(ready.status, 200);
  stage = "verify access after app restart";
  const { exp } = JSON.parse(Buffer.from(media.data.token.split(".")[1], "base64url").toString());
  assert.ok(exp * 1000 > Date.now() + 12000, "Guest token expired before revocation check");
  assert.equal((await api(room + "/media", site, {}, guest)).status, 403);
  await api.connect(media.data, guest, true);
  const newGuest = await api(room + "/join", site, { name: "Guest rejoining", password }, guest);
  const fresh = sessionCookie(newGuest, "mp_" + code);
  assert.ok(fresh !== guest && newGuest.data.participantId !== joined.data.participantId);
  assert.equal((await api(room + "/state", site, undefined, fresh)).data.me.status, "waiting");
  const readmit = room + "/participants/" + newGuest.data.participantId + "/action";
  assert.equal((await api(readmit, site, { action: "admit" }, host)).status, 200);
  for (const cookie of [host, fresh]) {
    const grant = await api(room + "/media", site, {}, cookie);
    assert.equal(grant.status, 200);
    await api.connect(grant.data, cookie);
  }
  assert.equal((await api(room + "/end", site, {}, host)).status, 200);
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
  if (process.argv[1] === 'verify-upgrade') {
    const { rows } = await db.query("SELECT current_user AS username, rolsuper, rolcanlogin, pg_get_userbyid(datdba) AS owner FROM pg_roles, pg_database WHERE rolname=current_user AND datname=current_database()");
    assert.deepEqual(rows, [{ username: 'meeting', rolsuper: false, rolcanlogin: true, owner: 'meeting' }]);
  }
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
    if (process.argv[1] === 'verify')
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
    "scripts/recording-archive.mjs",
    "infra/compose.production.yaml",
    "infra/compose.edge.yaml",
    "infra/Caddyfile.example",
    "infra/postgres-start.sh",
    "infra/postgres-init.sql",
    "infra/postgres.production.hba",
    "infra/postgres.Dockerfile",
    "infra/redis.Dockerfile",
    "infra/caddy-local.Dockerfile",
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
    "\nCOVEMEET_APP_IMAGE=" + app + "\nCOVEMEET_LIVEKIT_IMAGE=" + livekit + "\n" +
      Object.entries(sidecars).filter(([, image]) => image !== undefined)
        .map(([service, image]) => "COVEMEET_" + (service === "edge" ? "CADDY" : service.toUpperCase()) + "_IMAGE=" + image + "\n").join(""),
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
  let targets;
  if (previous) {
    await upgradeOverlay({});
    const config = JSON.parse(await compose(primary, "config", "--format", "json"));
    targets = {};
    for (const service of Object.keys(previous)) {
      const image = await docker("image", "inspect", "--format", "{{.Id}}", config.services[service].image);
      assert.match(image, /^sha256:[a-f0-9]{64}$/);
      assert.notEqual(image, previous[service], service + " upgrade requires distinct previous and target images");
      targets[service] = image;
    }
    await upgradeOverlay(previous);
  }
  stage = "start production services";
  await up(primary);
  stage = "edge TLS initialization";
  let api = await client(primary);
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
  const password = randomBytes(24).toString("hex");
  const schedule = await api("/api/schedules", portal, {
    title: "Recovery test",
    hostName: "Operator",
    mode: "meeting",
    password,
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
  if (previous) {
    stage = "upgrade populated production volumes";
    api = await upgrade(primary, targets, path, organizer);
  }
  const transfer = (project, command, ...options) =>
    node("scripts/backup.mjs", command, backup, "--project", project, ...options);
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
  stage = "restore after a database rollback";
  await up(recovered, "postgres");
  const readOnly = (enabled) => compose(recovered, "exec", "-T", "postgres", "psql",
    "-XAtq", "-U", "postgres", "-d", "meeting", "-v", "ON_ERROR_STOP=1", "-c",
    "ALTER ROLE meeting " + (enabled ? "SET default_transaction_read_only = on" : "RESET default_transaction_read_only"));
  await readOnly(true);
  await assert.rejects(transfer(recovered, "restore"), /Docker command failed at pg_restore/);
  await readOnly(false);
  assert.equal(await sql(recovered, "SELECT count(*) FROM pg_tables WHERE schemaname='public'"), "0");
  await assert.rejects(transfer(recovered, "restore"), /empty ciphertext volume/);
  await transfer(recovered, "restore", "--resume");
  check("failed database restore rolled back and a verified ciphertext retry succeeded");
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
  stage = "start restored schedule and join through the HTTPS edge";
  await startRestoredMeeting(restored, path, session, password);
  check("kick survived an API restart with an unexpired grant, host and readmitted guest joined over WSS and ended the call");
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
