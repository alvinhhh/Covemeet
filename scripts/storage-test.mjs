#!/usr/bin/env node
// Disposable S3 compatibility fixture. No real media, cloud credentials or production data.
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaults = { TEST_S3_ENDPOINT: "http://127.0.0.1:19000", TEST_S3_REGION: "us-east-1" };
function ensure(condition, message) {
  if (!condition) throw new Error(message);
}
async function privateDirectory(directory) {
  await mkdir(directory, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const stat = await lstat(directory);
  ensure(stat.isDirectory() && (stat.mode & 0o077) === 0,
    "Storage test directories must be private directories, not links (mode 0700).");
}
export async function storageTest(command, { repoRoot = root, environment = process.env, launch = spawn } = {}) {
  ensure(["setup", "start", "stop"].includes(command), "node scripts/storage-test.mjs setup|start|stop");
  await privateDirectory(resolve(repoRoot, "runtime"));
  const directory = resolve(repoRoot, "runtime/storage-test");
  await privateDirectory(directory);
  const envFile = resolve(directory, ".env");
  const generated = {
    ...defaults,
    TEST_S3_ACCESS_KEY: randomBytes(18).toString("hex"),
    TEST_S3_SECRET_KEY: randomBytes(32).toString("hex"),
  };
  await writeFile(envFile, Object.entries(generated).map(([key, value]) => `${key}=${value}`).join("\n") + "\n",
    { flag: "wx", mode: 0o600 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  const stat = await lstat(envFile);
  ensure(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600,
    "Storage test .env must be a private regular file without links (mode 0600).");
  const file = await open(envFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let config;
  try {
    const opened = await file.stat();
    ensure(opened.dev === stat.dev && opened.ino === stat.ino &&
      opened.isFile() && opened.nlink === 1 && opened.size <= 1024 && (opened.mode & 0o777) === 0o600,
      "Storage test .env must be a private regular file without links (mode 0600).");
    const pairs = (await file.readFile("utf8")).replace(/\n$/, "").split("\n").map((line) => line.split("="));
    config = Object.fromEntries(pairs);
    ensure(pairs.length === 4 && pairs.every((pair) => pair.length === 2) && Object.keys(config).length === 4 &&
      Object.entries(defaults).every(([key, value]) => config[key] === value) &&
      /^[a-f0-9]{36}$/.test(config.TEST_S3_ACCESS_KEY ?? "") &&
      /^[a-f0-9]{64}$/.test(config.TEST_S3_SECRET_KEY ?? ""),
    "Expected generated loopback storage test configuration; do not use provider credentials or endpoints.");
  } finally {
    await file.close();
  }
  ensure(Object.entries(config).every(([key, value]) => environment[key] === undefined || environment[key] === value),
    "Unset conflicting ambient TEST_S3_* values before using the storage fixture.");
  if (command === "setup") return;
  const env = Object.fromEntries(Object.entries(environment).filter(([key]) => !/^(AWS_|MINIO_|TEST_S3_|COMPOSE_)/.test(key)));
  await new Promise((resolve, reject) => {
    const child = launch("docker", [
      "compose",
      "-p",
      "covemeet-storage-test",
      "--env-file",
      envFile,
      "-f",
      "infra/compose.storage-test.yaml",
      ...(command === "start"
        ? ["up", "--build", "-d", "--wait", "--wait-timeout", "60"]
        : ["down", "--timeout", "15"]),
    ], { cwd: repoRoot, stdio: "inherit", env });
    child.once("error", () => reject(new Error("Could not execute Docker for the storage fixture.")));
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`Storage fixture ${command} failed (${code ?? "signal"}).`)));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await storageTest(process.argv[2]);
    if (process.argv[2] === "setup") console.log("Storage test configuration is ready.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
