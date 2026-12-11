import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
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
  assert.doesNotMatch(await readFile(path("livekit.production.yaml"), "utf8"), /^turn:/m);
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
