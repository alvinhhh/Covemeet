import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmod, cp, link, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseEnv } from "node:util";
import { configureProduction, productionTemplate } from "./production.mjs";

const options = { site: "https://meet.example.test", "media-ip": "192.0.2.17" };
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "covemeet-production-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  for (const name of [".env.example", "scripts/bootstrap.mjs", "scripts/production.mjs"]) {
    await cp(new URL("../" + name, import.meta.url), join(root, name));
  }
  const init = (...args) =>
    execFileSync(process.execPath, ["scripts/bootstrap.mjs", "--production", ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    });
  const path = (...names) => join(root, "runtime", ...names);
  const env = async () => parseEnv(await readFile(join(root, ".env"), "utf8"));
  return { init, path, env, root };
}

test("production initialization rejects unsafe origins and unusable media addresses before writing secrets", () => {
  for (const site of [
    "http://meet.example.test",
    "https://a:b@meet.example.test",
    "https://meet.example.test/path",
    "https://meet.example.test?name=value",
    "https://meet.example.test/#token",
  ]) {
    assert.throws(() => productionTemplate("", { ...options, site }));
  }
  for (const ip of [
    "127.1.2.3",
    "0.0.0.0",
    "::",
    "224.0.0.10",
    "169.254.0.2",
    "10.0.0.999",
    "localhost",
  ]) {
    assert.throws(() => productionTemplate("", { ...options, "media-ip": ip }));
  }
});

test("bootstrap writes isolated database credentials and verified TLS, never replaces existing secrets", async (t) => {
  const { init, path, env, root } = await fixture(t);
  const args = [
    "--site",
    options.site,
    "--portal",
    "https://portal.example.test",
    "--media-ip",
    options["media-ip"],
  ];
  const log = init(...args);
  const values = await env();
  assert.equal(values.CADDY_SITES, "https://meet.example.test https://portal.example.test");
  assert.equal(values.SMTP_HOST, "");
  assert.equal(values.RECORDING_ENABLED, "false");
  assert.equal(values.NODE_ENV, "production");
  for (const key of [
    "CREATION_KEY",
    "SESSION_SECRET",
    "LIVEKIT_API_SECRET",
    "POSTGRES_PASSWORD",
    "RECORDING_KEK",
  ]) {
    assert.ok(values[key].length >= 32 && !log.includes(values[key]));
  }
  const tls = path("postgres-tls");
  assert.deepEqual((await readdir(tls)).sort(), ["root.crt", "server.crt", "server.key"]);
  const leaf = new X509Certificate(await readFile(join(tls, "server.crt")));
  assert.equal(leaf.checkHost("postgres"), "postgres");
  assert.equal(leaf.checkHost("localhost"), undefined);
  for (const file of [join(root, ".env"), path("livekit.production.yaml"), join(tls, "server.key")])
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(tls)).mode & 0o777, 0o700);
  assert.throws(() => init(...args), /already exists/);
  assert.throws(
    () => execFileSync(process.execPath, ["scripts/bootstrap.mjs"], { cwd: root, stdio: "pipe" }),
    /production installation/,
  );
  await assert.rejects(stat(path("livekit.yaml")), { code: "ENOENT" });
  init();
  assert.deepEqual(await env(), values);
  assert.equal(
    new X509Certificate(await readFile(join(tls, "server.crt"))).fingerprint256,
    leaf.fingerprint256,
  );
  await assert.rejects(configureProduction(root, { ...values, CREATION_KEY: "" }), /CREATION_KEY/);
  await assert.rejects(
    configureProduction(root, { ...values, CADDY_SITES: "https://other.example.test" }),
    /CADDY_SITES/,
  );
  await assert.rejects(
    configureProduction(root, { ...values, TURN_DOMAIN: "turn.example.test" }),
    /TURN_CERT_FILE/,
  );
  await writeFile(join(tls, "server.key"), "invalid");
  assert.throws(() => init());
  assert.equal(await readFile(join(tls, "server.key"), "utf8"), "invalid");
});

test("single-site setup and externally provided TURN certificate/key validation", async (t) => {
  const { init, env, root, path } = await fixture(t);
  init("--site", options.site, "--media-ip", options["media-ip"]);
  const values = await env();
  assert.equal(values.CADDY_SITES, options.site);
  const config = await readFile(path("livekit.production.yaml"), "utf8");
  assert.doesNotMatch(config, /^turn:/m);
  assert.match(config, /  udp_port: 7882\n  batch_io:\n    batch_size: 1024\n    max_flush_interval: 2ms\n  use_external_ip: false/);
  const turn = {
    ...values,
    TURN_DOMAIN: "turn.example.test",
    TURN_CERT_FILE: path("turn.crt"),
    TURN_KEY_FILE: path("turn.key"),
    EDGE_BIND_IP: "192.0.2.17",
    TURN_BIND_IP: "192.0.2.18",
  };
  execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=turn.example.test",
      "-addext",
      "subjectAltName=DNS:turn.example.test",
      "-keyout",
      turn.TURN_KEY_FILE,
      "-out",
      turn.TURN_CERT_FILE,
    ],
    { stdio: "pipe" },
  );
  const yaml = await configureProduction(root, turn);
  assert.match(yaml, /tls_port: 443/);
  assert.match(yaml, /udp_port: 3478/);
  assert.doesNotMatch(yaml, /allow_restricted/);
  await assert.rejects(
    configureProduction(root, { ...turn, TURN_BIND_IP: turn.EDGE_BIND_IP }),
    /must be different/,
  );
  await assert.rejects(configureProduction(root, { ...turn, TURN_BIND_IP: "0.0.0.0" }), /TURN_BIND_IP/);
  await assert.rejects(configureProduction(root, { ...turn, EDGE_BIND_IP: "" }), /EDGE_BIND_IP/);
  await assert.rejects(
    configureProduction(root, { ...turn, TURN_DOMAIN: "other.example.test" }),
    /hostname/,
  );
  await assert.rejects(
    configureProduction(root, { ...turn, TURN_KEY_FILE: path("postgres-tls", "server.key") }),
    /hostname/,
  );
});

test("bootstrap refuses a linked generated configuration without overwriting deployment secrets", async (t) => {
  const { init, root, path } = await fixture(t);
  init("--site", options.site, "--media-ip", options["media-ip"]);
  const secrets = await readFile(join(root, ".env"));
  const configuration = path("livekit.production.yaml");
  await rm(configuration);
  await symlink(join(root, ".env"), configuration);
  assert.throws(() => init(), /regular file, not a link/);
  assert.deepEqual(await readFile(join(root, ".env")), secrets);
});

test("bootstrap rejects linked environment files without changing their targets or permissions", async (t) => {
  const { init, root } = await fixture(t);
  init("--site", options.site, "--media-ip", options["media-ip"]);
  const environment = join(root, ".env"), target = join(root, "external.env");
  await rename(environment, target);
  await chmod(target, 0o644);
  const before = await readFile(target);
  for (const createLink of [symlink, link]) {
    await createLink(target, environment);
    assert.throws(() => init(), /without symbolic or hard links/);
    assert.equal((await stat(target)).mode & 0o777, 0o644);
    assert.deepEqual(await readFile(target), before);
    await rm(environment);
  }
});

test("bootstrap and certificate setup reject a linked runtime without changing its target", async (t) => {
  const { init, root, env, path } = await fixture(t);
  init("--site", options.site, "--media-ip", options["media-ip"]);
  const runtime = join(root, "runtime"), target = join(root, "external-runtime");
  await rename(runtime, target);
  await chmod(target, 0o755);
  await symlink(target, runtime);
  const configuration = await readFile(path("livekit.production.yaml"));
  assert.throws(() => init(), /runtime must be a directory, not a link/);
  await assert.rejects(configureProduction(root, await env()), /runtime must be a directory, not a link/);
  assert.equal((await stat(target)).mode & 0o777, 0o755);
  assert.deepEqual(await readFile(path("livekit.production.yaml")), configuration);
});

test("a failed configuration write preserves the previous complete file", async (t) => {
  const { init, root, path } = await fixture(t);
  init("--site", options.site, "--media-ip", options["media-ip"]);
  const configuration = path("livekit.production.yaml");
  const before = await readFile(configuration);
  // A zero file-size limit rejects the replacement write after it is opened.
  assert.throws(() => execFileSync(
    "/bin/sh",
    ["-c", 'ulimit -f 0; exec "$1" scripts/bootstrap.mjs --production', "sh", process.execPath],
    { cwd: root, stdio: "pipe" },
  ), (error) => {
    assert.match(error.stdout.toString(), /PostgreSQL TLS certificate expires/);
    return true;
  });
  assert.deepEqual(await readFile(configuration), before);
  assert.equal((await stat(configuration)).mode & 0o777, 0o600);
  init();
  assert.deepEqual(await readFile(configuration), before);
});
