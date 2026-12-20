import { execFileSync } from "node:child_process";
import { X509Certificate, createPrivateKey } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join, resolve } from "node:path";

// Allow a full webinar broadcast per buffer. Smaller batches can stall
// forwarding while the previous buffer flushes. Quiet calls flush on time.
export const rtcBatchIO = [
  "  batch_io:",
  "    batch_size: 1024",
  "    max_flush_interval: 2ms",
];

const defaults = {
  POSTGRES_TLS_CA_FILE: "../runtime/postgres-tls/root.crt",
  POSTGRES_TLS_CERT_FILE: "../runtime/postgres-tls/server.crt",
  POSTGRES_TLS_KEY_FILE: "../runtime/postgres-tls/server.key",
};

function origin(value) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.origin !== value.replace(/\/$/, "") ||
    !/^[a-z0-9.-]+$/.test(url.hostname)
  )
    throw new Error("Use an HTTPS origin with a DNS name and no path.");
  return url.origin;
}

function mediaIp(address, name = "LIVEKIT_NODE_IP") {
  if (
    !address ||
    !isIPv4(address) ||
    /^(0|127|169\.254)\./.test(address) ||
    Number(address.split(".")[0]) >= 224
  )
    throw new Error("Set a reachable unicast IPv4 address for " + name + ".");
  return address;
}

function sites(site, portal) {
  return [...new Set([origin(site), origin(portal || site)])].join(" ");
}

export function productionTemplate(contents, options) {
  if (!options.site || !options["media-ip"])
    throw new Error(
      "Set --site https://meet.example.com and --media-ip with the address of the media server.",
    );
  const site = origin(options.site);
  const portal = options.portal ? origin(options.portal) : "";
  const values = {
    NODE_ENV: "production",
    SITE_ORIGIN: site,
    PORTAL_ORIGIN: portal,
    LIVEKIT_NODE_IP: mediaIp(options["media-ip"]),
    SMTP_HOST: "",
    RECORDING_DIR: "/recordings",
    LIVEKIT_URL: "http://livekit:7880",
  };
  const configured = contents
    .replace(/^# Local development only.*$/m, "# Self-hosted installation. Keep this file private.")
    .replace(/^# PORTAL_ORIGIN=.*$/m, "PORTAL_ORIGIN=")
    .replace(/^([A-Z_]+)=.*$/gm, (line, key) =>
      Object.hasOwn(values, key) ? key + "=" + values[key] : line,
    )
    .replace("@127.0.0.1:55432/meeting", "@postgres:5432/meeting");
  return (
    configured +
    "\nCADDY_SITES=" +
    JSON.stringify(sites(site, portal)) +
    "\n" +
    Object.entries(defaults)
      .map(([key, value]) => key + "=" + value + "\n")
      .join("")
  );
}

function openssl(directory, ...args) {
  try {
    execFileSync("openssl", args, { cwd: directory, stdio: "ignore", timeout: 15000 });
  } catch {
    throw new Error(
      "PostgreSQL TLS setup failed. Check OpenSSL 3, the certificate chain, expiry and DNS name postgres.",
    );
  }
}

async function createCertificates(root) {
  const runtime = join(root, "runtime");
  const directory = join(runtime, "postgres-tls");
  const existingRuntime = await lstat(runtime).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existingRuntime && !existingRuntime.isDirectory())
    throw new Error("runtime must be a directory, not a link.");
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  const existing = await lstat(directory).catch((err) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (existing) {
    if (!existing.isDirectory()) throw new Error("Expected a private runtime/postgres-tls directory.");
    return;
  }
  const tmp = await mkdtemp(join(runtime, ".tls-"));
  try {
    const req = ["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
    openssl(
      tmp,
      ...req,
      "-x509",
      "-days",
      "825",
      "-subj",
      "/CN=Covemeet internal database CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign",
      "-keyout",
      "ca.key",
      "-out",
      "root.crt",
    );
    openssl(tmp, ...req, "-subj", "/CN=postgres", "-keyout", "server.key", "-out", "server.csr");
    await writeFile(
      join(tmp, "extensions"),
      "subjectAltName=DNS:postgres\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n",
    );
    openssl(
      tmp,
      "x509",
      "-req",
      "-in",
      "server.csr",
      "-CA",
      "root.crt",
      "-CAkey",
      "ca.key",
      "-days",
      "730",
      "-set_serial",
      "1",
      "-extfile",
      "extensions",
      "-out",
      "server.crt",
    );
    for (const name of ["ca.key", "server.csr", "extensions"]) await rm(join(tmp, name));
    await chmod(join(tmp, "server.key"), 0o600);
    // Inside a private directory, the two public certificates must also be
    // readable by the database and application container users.
    for (const name of ["root.crt", "server.crt"]) await chmod(join(tmp, name), 0o644);
    await rename(tmp, directory);
  } finally {
    await rm(tmp, { force: true, recursive: true });
  }
}

export async function configureProduction(root, env) {
  const addresses = sites(env.SITE_ORIGIN, env.PORTAL_ORIGIN);
  if (env.CADDY_SITES && env.CADDY_SITES !== addresses)
    throw new Error("CADDY_SITES must match SITE_ORIGIN and PORTAL_ORIGIN in order.");
  mediaIp(env.LIVEKIT_NODE_IP);
  if (env.EDITION !== "self-hosted" || env.NODE_ENV !== "production")
    throw new Error("Set EDITION=self-hosted and NODE_ENV=production in .env.");
  for (const key of [
    "SESSION_SECRET",
    "CREATION_KEY",
    "LIVEKIT_API_SECRET",
    "REDIS_PASSWORD",
    "POSTGRES_PASSWORD",
  ]) {
    if ((env[key]?.length ?? 0) < 32)
      throw new Error("Supply a random " + key + " of at least 32 characters.");
  }
  if (!/^[A-Za-z0-9_-]+$/.test(env.POSTGRES_PASSWORD))
    throw new Error("Use a URL-safe database password (letters, digits, underscore and hyphen).");
  const keys = Object.keys(defaults);
  if (!keys.every((key) => env[key])) throw new Error("Configure the three POSTGRES_TLS file paths.");
  if (keys.every((key) => defaults[key] === env[key])) await createCertificates(root);
  const [ca, cert, key] = keys.map((name) => resolve(root, "infra", env[name]));
  openssl(root, "verify", "-CAfile", ca, "-purpose", "sslserver", "-verify_hostname", "postgres", cert);
  const leaf = new X509Certificate(await readFile(cert));
  if (!leaf.checkPrivateKey(createPrivateKey(await readFile(key))))
    throw new Error("The database key does not match its certificate.");
  console.log("PostgreSQL TLS certificate expires " + leaf.validTo + ".");
  if (env.EDGE_BIND_IP) mediaIp(env.EDGE_BIND_IP, "EDGE_BIND_IP");
  if (!env.TURN_DOMAIN && !env.TURN_CERT_FILE && !env.TURN_KEY_FILE && !env.TURN_BIND_IP) return "";
  if (
    !env.TURN_DOMAIN ||
    !/^[a-z0-9.-]+$/.test(env.TURN_DOMAIN) ||
    !env.TURN_CERT_FILE ||
    !env.TURN_KEY_FILE
  )
    throw new Error("Set TURN_DOMAIN, TURN_CERT_FILE and TURN_KEY_FILE together.");
  mediaIp(env.TURN_BIND_IP, "TURN_BIND_IP");
  mediaIp(env.EDGE_BIND_IP, "EDGE_BIND_IP");
  if (env.TURN_BIND_IP === env.EDGE_BIND_IP)
    throw new Error("TURN_BIND_IP and EDGE_BIND_IP must be different for TCP 443.");
  const turn = new X509Certificate(await readFile(resolve(root, "infra", env.TURN_CERT_FILE)));
  if (
    !turn.checkHost(env.TURN_DOMAIN) ||
    Date.parse(turn.validFrom) > Date.now() ||
    Date.parse(turn.validTo) <= Date.now() ||
    !turn.checkPrivateKey(createPrivateKey(await readFile(resolve(root, "infra", env.TURN_KEY_FILE))))
  )
    throw new Error("Check the TURN hostname, certificate lifetime and key.");
  return [
    "turn:",
    "  enabled: true",
    "  domain: " + JSON.stringify(env.TURN_DOMAIN),
    "  tls_port: 443",
    "  udp_port: 3478",
    "  cert_file: /etc/turn/server.crt",
    "  key_file: /etc/turn/server.key",
    "  ttl_seconds: 300",
    "  per_user_relay_allocation_limit: 4",
    "",
  ].join("\n");
}
