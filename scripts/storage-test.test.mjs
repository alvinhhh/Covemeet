import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { storageTest } from "./storage-test.mjs";

const config = {
  TEST_S3_ENDPOINT: "http://127.0.0.1:19000",
  TEST_S3_REGION: "us-east-1",
  TEST_S3_ACCESS_KEY: "a".repeat(36),
  TEST_S3_SECRET_KEY: "b".repeat(64),
};
const text = Object.entries(config).map(([key, value]) => `${key}=${value}`).join("\n") + "\n";
const mode = async (file) => (await lstat(file)).mode & 0o777;

async function fixture(t, existing = true) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "covemeet-storage-unit-"));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const directory = path.join(repoRoot, "runtime/storage-test");
  const envFile = path.join(directory, ".env");
  if (existing) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(envFile, text, { mode: 0o600 });
  }
  const calls = [];
  const launch = (bin, args, options) => {
    calls.push({ bin, args, options });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", 0));
    return child;
  };
  const run = (command, environment = {}, start = launch) =>
    storageTest(command, { repoRoot, environment, launch: start });
  return { repoRoot, directory, envFile, calls, run };
}

test("setup creates private configuration and preserves existing contents and permissions", async (t) => {
  const f = await fixture(t, false);
  await f.run("setup");
  const generated = await readFile(f.envFile, "utf8");
  assert.match(generated, /^TEST_S3_ENDPOINT=http:\/\/127\.0\.0\.1:19000\nTEST_S3_REGION=us-east-1\nTEST_S3_ACCESS_KEY=[a-f0-9]{36}\nTEST_S3_SECRET_KEY=[a-f0-9]{64}\n$/);
  await f.run("setup");
  assert.equal(await readFile(f.envFile, "utf8"), generated);
  assert.equal(await mode(path.join(f.repoRoot, "runtime")), 0o700);
  assert.equal(await mode(f.directory), 0o700);
  assert.equal(await mode(f.envFile), 0o600);
  assert.deepEqual(f.calls, []);
});

test("start waits for health and removes ambient credentials and Compose overrides", async (t) => {
  const f = await fixture(t);
  await f.run("start", {
    ...config, PATH: "/fixture/bin", AWS_ACCESS_KEY_ID: "ambient",
    MINIO_ROOT_PASSWORD: "ambient", TEST_S3_OTHER: "ambient", COMPOSE_FILE: "other.yaml",
  });
  assert.equal(f.calls.length, 1);
  const { bin, args, options } = f.calls[0];
  assert.equal(bin, "docker");
  assert.deepEqual(args, ["compose", "-p", "covemeet-storage-test", "--env-file", f.envFile,
    "-f", "infra/compose.storage-test.yaml", "up", "--build", "-d", "--wait", "--wait-timeout", "60"]);
  assert.deepEqual(options, { cwd: f.repoRoot, stdio: "inherit", env: { PATH: "/fixture/bin" } });
  await f.run("stop");
  assert.deepEqual(f.calls[1].args.slice(-3), ["down", "--timeout", "15"]);
  assert.equal(await readFile(f.envFile, "utf8"), text);
  assert.equal(await mode(f.envFile), 0o600);
});

test("unhealthy startup and launch errors reject without replacing configuration", async (t) => {
  const f = await fixture(t);
  for (const event of ["close", "error"]) {
    await assert.rejects(f.run("start", {}, () => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit(event, event === "close" ? 1 : new Error("fixture")));
      return child;
    }), event === "close" ? /start failed \(1\)/ : /Could not execute Docker/);
  }
  assert.equal(await readFile(f.envFile, "utf8"), text);
  assert.equal(await mode(f.envFile), 0o600);
});

test("conflicting fixture environment fails before launch and leaves the file unchanged", async (t) => {
  const f = await fixture(t);
  for (const key of Object.keys(config))
    await assert.rejects(f.run("start", { [key]: "conflicting" }), /Unset conflicting ambient/);
  assert.deepEqual(f.calls, []);
  assert.equal(await readFile(f.envFile, "utf8"), text);
  assert.equal(await mode(f.envFile), 0o600);
});

test("malformed or non-fixture environment files are rejected without rewriting", async (t) => {
  const f = await fixture(t);
  const malformed = [
    text.replace("http://127.0.0.1:19000", "https://provider.example.test"),
    text.replace("TEST_S3_REGION", "TEST_S3_ENDPOINT"),
    text.replace("a".repeat(36), "short"),
    text + "EXTRA=value\n",
    "x".repeat(1025),
    text.replace("a".repeat(36), "a".repeat(36) + "=ignored"),
  ];
  for (const value of malformed) {
    await writeFile(f.envFile, value);
    await assert.rejects(f.run("setup"), /generated loopback|private regular file/);
    assert.equal(await readFile(f.envFile, "utf8"), value);
    assert.equal(await mode(f.envFile), 0o600);
  }
  assert.deepEqual(f.calls, []);
});

for (const location of ["runtime", "runtime/storage-test", "runtime/storage-test/.env"]) {
  test(`insecure ${location} permissions are rejected rather than changed`, async (t) => {
    const f = await fixture(t);
    const target = path.join(f.repoRoot, location);
    const unsafe = location.endsWith(".env") ? 0o644 : 0o755;
    await chmod(target, unsafe);
    await assert.rejects(f.run("start"), /private directories|private regular file/);
    assert.equal(await mode(target), unsafe);
    assert.equal(await readFile(f.envFile, "utf8"), text);
    assert.deepEqual(f.calls, []);
  });

  test(`symlinked ${location} is rejected without changing its target`, async (t) => {
    const f = await fixture(t, false);
    const target = path.join(f.repoRoot, "outside");
    const file = location.endsWith(".env");
    if (file) await writeFile(target, "preserved", { mode: 0o600 });
    else await mkdir(target, { mode: 0o700 });
    const link = path.join(f.repoRoot, location);
    await mkdir(path.dirname(link), { recursive: true, mode: 0o700 });
    await symlink(target, link);
    await assert.rejects(f.run("start"), /private directories|private regular file/);
    assert.equal(await readlink(link), target);
    assert.equal(await mode(target), file ? 0o600 : 0o700);
    if (file) assert.equal(await readFile(target, "utf8"), "preserved");
    else assert.deepEqual(await readdir(target), []);
    assert.deepEqual(f.calls, []);
  });
}
