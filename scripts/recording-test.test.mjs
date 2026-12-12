import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmod, link, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { localEndpoint, removePlaintext, reviewedImages, scrub } from "./recording-test.mjs";

test("recording tests require all eight local image IDs and a local Docker socket", () => {
  const id = "sha256:" + "a".repeat(64);
  const names = ["APP", "RUNNER", "LIVEKIT", "EGRESS", "POSTGRES", "REDIS", "MAILPIT", "CADDY"];
  const env = Object.fromEntries(names.map((name) => ["RECORDING_TEST_" + name + "_IMAGE", id]));
  assert.deepEqual(Object.keys(reviewedImages(env)), names);
  for (const name of names) {
    for (const value of [undefined, "local:latest", id + "1"]) {
      assert.throws(() => reviewedImages({ ...env, ["RECORDING_TEST_" + name + "_IMAGE"]: value }));
    }
  }
  localEndpoint("unix:///var/run/docker.sock");
  for (const url of ["tcp://example.test:2376", "ssh://example.test", "unix://example.test/path"]) {
    assert.throws(() => localEndpoint(url));
  }
});

test("execution log strips repeated credentials and media tokens", () => {
  const output = scrub("abc=xyz abc=xyz access_token=grant&room=ok Bearer private eyJabc.one.two", ["abc=xyz"]);
  assert.doesNotMatch(output, /xyz|grant|private|eyJ/);
  assert.match(output, /room=ok/);
});

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "recording-cleanup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "webinar-" + randomUUID() + ".mp4");
  const other = path.join(directory, "report.json");
  await writeFile(other, "preserved", { mode: 0o600 });
  return { directory, file, other };
}

test("cleanup accepts only the fixture's private plaintext artifact", async (t) => {
  const { directory, file, other } = await fixture(t);
  await writeFile(file, "media", { mode: 0o600 });
  await removePlaintext(directory);
  await removePlaintext(directory);
  assert.deepEqual(await readdir(directory), [path.basename(other)]);
  await writeFile(path.join(directory, "unrelated.mp4"), "preserved");
  await assert.rejects(removePlaintext(directory), /Unexpected plaintext/);
  assert.equal(await readFile(path.join(directory, "unrelated.mp4"), "utf8"), "preserved");
});

test("cleanup refuses links, pipes, and files or directories accessible to other users", async (t) => {
  const { directory, file, other } = await fixture(t);
  await symlink(other, file);
  await assert.rejects(removePlaintext(directory));
  await unlink(file);
  await link(other, file);
  await assert.rejects(removePlaintext(directory), /Private owned plaintext/);
  await unlink(file);
  execFileSync("mkfifo", [file]);
  await assert.rejects(removePlaintext(directory), /Private owned plaintext/);
  await unlink(file);
  await writeFile(file, "media");
  await chmod(file, 0o644);
  await assert.rejects(removePlaintext(directory), /Private owned plaintext/);
  await chmod(directory, 0o755);
  await assert.rejects(removePlaintext(directory), /Private owned evidence/);
  assert.equal(await readFile(other, "utf8"), "preserved");
  assert.equal(await readFile(file, "utf8"), "media");
});
