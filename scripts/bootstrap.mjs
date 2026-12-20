#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { configureProduction, productionTemplate, rtcBatchIO } from "./production.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values: options } = parseArgs({
  options: {
    production: { type: "boolean" },
    site: { type: "string" },
    portal: { type: "string" },
    "media-ip": { type: "string" },
  },
});
const production = options.production;
const initializing = options.site || options.portal || options["media-ip"];
if (initializing && !production) throw new Error("Use --production with --site and --media-ip.");
const envPath = resolve(root, ".env");
const replacements = {
  POSTGRES_PASSWORD: randomBytes(32).toString("base64url"),
  SESSION_SECRET: randomBytes(32).toString("base64url"),
  CREATION_KEY: randomBytes(32).toString("base64url"),
  LIVEKIT_API_KEY: `MP${randomBytes(12).toString("hex")}`,
  LIVEKIT_API_SECRET: randomBytes(48).toString("base64url"),
  REDIS_PASSWORD: randomBytes(32).toString("base64url"),
  RECORDING_KEK: randomBytes(32).toString("base64"),
  RECORDING_DIR: JSON.stringify(resolve(root, "runtime/recordings")),
  LOCAL_UID: String(process.getuid?.() ?? 1000),
  LOCAL_GID: String(process.getgid?.() ?? 1000),
};

if (!production || initializing)
  try {
    const template = await readFile(resolve(root, ".env.example"), "utf8");
    const contents = template.replace(/__([A-Z_]+)__/g, (_, key) => {
      if (!(key in replacements)) throw new Error(`Unknown environment placeholder: ${key}`);
      return replacements[key];
    });
    await writeFile(envPath, production ? productionTemplate(contents, options) : contents, {
      flag: "wx",
      mode: 0o600,
    });
    console.log("Created .env with unique secrets. Existing secrets are never overwritten.");
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (initializing)
      throw new Error(
        "An .env already exists. Edit it and run with --production alone to keep its keys.",
      );
    console.log("Kept existing .env.");
  }

const envStat = await lstat(envPath);
if (!envStat.isFile() || envStat.nlink !== 1)
  throw new Error("The .env must be a regular file without symbolic or hard links.");
await chmod(envPath, 0o600);
const env = parseEnv(await readFile(envPath, "utf8"));
if (!production && env.NODE_ENV === "production")
  throw new Error(
    "This is a production installation. Use --production or a separate checkout for development.",
  );
for (const key of [
  "POSTGRES_PASSWORD",
  "SESSION_SECRET",
  "LIVEKIT_API_KEY",
  "LIVEKIT_API_SECRET",
  "REDIS_PASSWORD",
  "RECORDING_KEK",
]) {
  if (!env[key] || /^__[A-Z_]+__$/.test(env[key]))
    throw new Error(`Set ${key} in .env before rendering configuration.`);
}
if (Buffer.from(env.RECORDING_KEK, "base64").length !== 32)
  throw new Error("RECORDING_KEK must encode exactly 32 bytes.");
if (!isIP(env.LIVEKIT_NODE_IP)) throw new Error("LIVEKIT_NODE_IP must be a literal IP address.");
const turn = production ? await configureProduction(root, env) : "";
for (const directory of [
  "runtime",
  "runtime/recordings",
  "runtime/recordings/raw",
  "runtime/recordings/encrypted",
]) {
  const location = resolve(root, directory);
  const existing = await lstat(location).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing && !existing.isDirectory())
    throw new Error(directory + " must be a directory, not a link.");
  await mkdir(location, { recursive: true, mode: 0o700 });
  await chmod(location, 0o700);
}
const quote = JSON.stringify;
const livekit = `# Generated from .env. Do not commit.\nport: 7880\nbind_addresses:\n  - 0.0.0.0\nrtc:\n  tcp_port: 7881\n  udp_port: 7882\n${production ? rtcBatchIO.join("\n") + "\n" : ""}  use_external_ip: false\n  node_ip: ${quote(env.LIVEKIT_NODE_IP)}\n  advertise_internal_ip: ${!production}\n  enable_loopback_candidate: ${!production}\nredis:\n  address: redis:6379\n  password: ${quote(env.REDIS_PASSWORD)}\nkeys:\n  ${quote(env.LIVEKIT_API_KEY)}: ${quote(env.LIVEKIT_API_SECRET)}\nlogging:\n  level: warn\n`;
const configPath = resolve(root, `runtime/livekit${production ? ".production" : ""}.yaml`);
const existingConfig = await lstat(configPath).catch((error) => {
  if (error.code !== "ENOENT") throw error;
});
if (existingConfig && !existingConfig.isFile())
  throw new Error("The generated LiveKit configuration must be a regular file, not a link.");
// Keep the previous configuration intact until the complete replacement exists.
const temporary = await mkdtemp(resolve(root, "runtime/.livekit-"));
try {
  const replacement = resolve(temporary, "livekit.yaml");
  await writeFile(replacement, livekit + turn, { flag: "wx", mode: 0o600 });
  await rename(replacement, configPath);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
console.log(
  `Rendered ${production ? "production" : "local"} LiveKit configuration. No secrets were printed.`,
);
