import assert from "node:assert/strict";
import { link, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile, symlink } from "node:fs/promises";
import os from "node:os";
import { closeSync, openSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { packRecordings, unpackRecordings } from "./recording-archive.mjs";
import path from "node:path";
import test from "node:test";
import { executeBackup, parseArguments, validateArchive } from "./backup.mjs";

function archive(entries = [{ name: "./", type: "5", content: "" }]) {
  const chunks = [];
  for (const { name, type = "0", content = "fixture ciphertext", declaredSize, edit } of entries) {
    const body = Buffer.from(content);
    const header = Buffer.alloc(512);
    const put = (offset, value) => header.write(value, offset, "ascii");
    put(0, name);
    put(100, "0000600\0");
    put(108, "0001750\0");
    put(116, "0001750\0");
    put(124, (declaredSize ?? body.length).toString(8).padStart(11, "0") + "\0");
    put(136, "00000000000\0");
    put(148, "        ");
    put(156, type);
    put(257, "ustar\0");
    put(263, "00");
    edit?.(put);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    put(148, checksum.toString(8).padStart(6, "0") + "\0 ");
    chunks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}

async function fixture(
  t,
  {
    recordingArchive = archive(),
    state = "exited",
    database = "empty",
    files = "0",
    exists = true,
    owner = "fixture",
  } = {},
) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "covemeet-backup-test-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const repoRoot = path.join(temporary, "repo");
  await mkdir(repoRoot);
  const directory = path.join(temporary, "backup");
  const calls = [];
  const run = async (args, options = {}) => {
    calls.push({ args, options });
    if (args.includes("ps"))
      return JSON.stringify([
        { Service: "postgres", State: "running" },
        { Service: "app", State: state },
      ]);
    if (args.includes("config"))
      return JSON.stringify({
        name: "fixture",
        services: { app: { image: "fixture-app:tested" } },
        volumes: { "encrypted-recordings": { name: "fixture_encrypted-recordings" } },
      });
    if (args[0] === "volume" && args[1] === "ls") return exists ? "fixture_encrypted-recordings" : "";
    if (args[0] === "volume" && args[1] === "inspect") return owner + "/encrypted-recordings";
    if (args.includes("psql")) return database;
    if (args.some((value) => value.includes("readdirSync('/recordings/encrypted').length")))
      return files;
    if (options.outputFile)
      await writeFile(
        options.outputFile,
        args.includes("pg_dump") ? Buffer.from("PGDMP fixture") : recordingArchive,
        { flag: "wx", mode: 0o600 },
      );
    return "";
  };
  const backup = () =>
    executeBackup({ action: "backup", directory, project: "isolated-target" }, { run, repoRoot });
  const restore = () =>
    executeBackup({ action: "restore", directory, project: "isolated-target" }, { run, repoRoot });
  return { temporary, repoRoot, directory, calls, run, backup, restore };
}

test("backup CLI requires an absolute directory and a plain Compose project name", () => {
  assert.deepEqual(parseArguments(["backup", "/offline/backup", "--project", "target"]), {
    action: "backup",
    directory: "/offline/backup",
    project: "target",
  });
  for (const args of [
    ["backup", "relative"],
    ["restore", "/backup", "--project", "-bad"],
    ["backup", "/backup", "--env-file", "other.env"],
    ["backup", "/backup", "--resume"],
    ["restore", "/backup", "--resume", "--resume"],
  ]) {
    assert.throws(() => parseArguments(args));
  }
  assert.deepEqual(parseArguments(["restore", "/backup", "--resume", "--project", "recovery"]), {
    action: "restore", directory: "/backup", project: "recovery", resume: true,
  });
});

test("cold backup exports only the database and ciphertext with private permissions and checksums", async (t) => {
  const f = await fixture(t, {
    recordingArchive: archive([
      { name: "./", type: "5", content: "" },
      { name: "./test.mprec", content: "ciphertext" },
    ]),
  });
  await f.backup();
  assert.equal((await stat(f.directory)).mode & 0o777, 0o700);
  for (const name of ["database.dump", "recordings.tar", "SHA256SUMS"]) {
    assert.equal((await stat(path.join(f.directory, name))).mode & 0o777, 0o600);
  }
  assert.match(
    await readFile(path.join(f.directory, "SHA256SUMS"), "utf8"),
    /^[a-f0-9]{64}  database.dump\n[a-f0-9]{64}  recordings.tar\n$/,
  );
  const dump = f.calls.find(({ args }) => args.includes("pg_dump"));
  assert.deepEqual(dump.args.slice(-9), [
    "postgres",
    "pg_dump",
    "-U",
    "meeting",
    "-d",
    "meeting",
    "-Fc",
    "--no-owner",
    "--no-acl",
  ]);
  const volume = f.calls.find(({ options }) => options.outputFile?.endsWith("recordings.tar"));
  assert.equal(volume.args[0], "run");
  assert.ok(volume.args.includes("--pull") && volume.args.includes("--read-only"));
  assert.equal(volume.args[volume.args.indexOf("--network") + 1], "none");
  assert.equal(
    volume.args[volume.args.indexOf("--mount") + 1],
    "type=volume,src=fixture_encrypted-recordings,dst=/recordings/encrypted,readonly",
  );
  assert.ok(!volume.args.includes("--build") && !volume.args.includes("--service-ports"));
  assert.ok(!JSON.stringify(f.calls).includes("/recordings/raw"));
  assert.ok(f.calls.some(({ args }) => args[0] === "image" && args.at(-1) === "fixture-app:tested"));
  const status = f.calls.find(({ args }) => args.includes("ps"));
  assert.deepEqual(status.args.slice(-6), ["--profile", "egress", "ps", "--all", "--format", "json"]);
});

test("backup never creates a missing volume or copies a foreign volume", async (t) => {
  for (const options of [{ exists: false }, { owner: "other-project" }]) {
    const f = await fixture(t, options);
    await assert.rejects(f.backup(), /[Cc]iphertext volume/);
    assert.ok(!f.calls.some(({ args }) => args[0] === "run" || args.includes("create")));
  }
});

test("restore accepts an empty recording volume and restores the database in one transaction", async (t) => {
  const f = await fixture(t);
  await f.backup();
  f.calls.length = 0;
  await f.restore();
  const extraction = f.calls.find(({ options }) => options.inputFile?.endsWith("recordings.tar"));
  assert.ok(extraction.args.includes("node") && extraction.args.includes("--input-type=module"));
  assert.ok(extraction.args.at(-1).includes('unpackRecordings(0, "/recordings/encrypted")'));
  const restore = f.calls.find(({ args }) => args.includes("pg_restore") && args.includes("-d"));
  assert.ok(restore.args.includes("--single-transaction") && restore.args.includes("--exit-on-error"));
  assert.ok(restore.args.includes("--no-owner") && restore.args.includes("--no-acl"));
  assert.ok(f.calls.indexOf(extraction) < f.calls.indexOf(restore));
  assert.ok(f.calls.every(({ args }) => args[0] !== "compose" || args.includes("isolated-target")));
  assert.ok(!f.calls.some(({ args }) => args.includes("up") || args.includes("--service-ports")));
});

test("restore rejects an invalid database dump before creating or writing target storage", async (t) => {
  const f = await fixture(t);
  // The checksum-valid bytes could be an incomplete export from another tool.
  await f.backup();
  f.calls.length = 0;
  const run = async (args, options) => {
    if (args.includes("pg_restore") && args.includes("--list")) {
      f.calls.push({ args, options });
      throw new Error("invalid dump header");
    }
    return f.run(args, options);
  };
  await assert.rejects(
    executeBackup({ action: "restore", directory: f.directory }, { run, repoRoot: f.repoRoot }),
    /invalid dump header/,
  );
  assert.ok(f.calls.some(({ args }) => args.includes("pg_restore") && args.includes("--list")));
  assert.ok(!f.calls.some(({ args }) => args[0] === "volume" || args[0] === "run" || args.includes("psql")));
  assert.ok(!f.calls.some(({ args }) => args.includes("pg_restore") && args.includes("-d")));
});

test("recording archives reject ambiguous fields even with a matching checksum", async (t) => {
  const { temporary } = await fixture(t);
  const file = path.join(temporary, "ambiguous.tar");
  for (const [offset, value] of [
    [0, "./recording\0suffix"],
    [124, "0000000001\x007"],
    [157, "\0link"],
    [263, "01"],
    [345, "\0prefix"],
  ]) {
    await writeFile(file, archive([{ name: "./recording", edit: (put) => put(offset, value) }]));
    await assert.rejects(validateArchive(file), /archive (field padding|number|header)/);
  }
});

test("restore refuses a nonempty database before extracting files", async (t) => {
  const f = await fixture(t, { database: "nonempty" });
  await f.backup();
  f.calls.length = 0;
  await assert.rejects(f.restore(), /empty target database/);
  assert.ok(!f.calls.some(({ args, options }) => options.inputFile?.endsWith("recordings.tar") || (args.includes("pg_restore") && args.includes("-d"))));
});

test("restore refuses a nonempty ciphertext volume without writing the database", async (t) => {
  const f = await fixture(t, { files: "1" });
  await f.backup();
  f.calls.length = 0;
  await assert.rejects(f.restore(), /empty ciphertext volume/);
  assert.ok(!f.calls.some(({ args, options }) => options.inputFile?.endsWith("recordings.tar") || (args.includes("pg_restore") && args.includes("-d"))));
});

test("resume checks a read-only volume before writing and still requires an empty database", async (t) => {
  for (const database of ["empty", "nonempty"]) {
    const f = await fixture(t, { files: "1", database });
    await f.backup();
    f.calls.length = 0;
    const resume = (run) => executeBackup(
      { action: "restore", directory: f.directory, resume: true },
      { run, repoRoot: f.repoRoot },
    );
    if (database === "nonempty") {
      await assert.rejects(resume(f.run), /empty target database/);
      assert(!f.calls.some(({ args }) => args[0] === "run"));
      continue;
    }
    await assert.rejects(resume(async (args, options) => {
      if (args[0] === "run") {
        assert(args.some((arg) => arg.endsWith("/encrypted,readonly")));
        assert(args.at(-1).endsWith('unpackRecordings(0, "/recordings/encrypted", "compare");'));
        throw new Error("mismatched volume");
      }
      return f.run(args, options);
    }), /mismatched volume/);
    assert(!f.calls.some(({ args }) => args.includes("--single-transaction")));
    await resume(f.run);
    const runs = f.calls.filter(({ args }) => args[0] === "run");
    assert.equal(runs.length, 2);
    assert(runs[0].args.some((arg) => arg.endsWith("/encrypted,readonly")));
    assert(runs[1].args.some((arg) => arg.endsWith("/encrypted")));
    assert(runs[1].args.at(-1).endsWith('unpackRecordings(0, "/recordings/encrypted", "resume");'));
    assert(f.calls.some(({ args }) => args.includes("--single-transaction")));
  }
});

test("restore detects corruption before invoking Docker", async (t) => {
  const f = await fixture(t);
  await f.backup();
  f.calls.length = 0;
  await writeFile(path.join(f.directory, "database.dump"), "modified");
  await assert.rejects(f.restore(), /checksum mismatch/);
  assert.equal(f.calls.length, 0);
});

test("backup refuses running, restarting, or paused writers", async (t) => {
  for (const state of ["running", "restarting", "paused"]) {
    const f = await fixture(t, { state });
    await assert.rejects(f.backup(), /Stop app and egress/);
    assert.equal(f.calls.length, 1);
    await assert.rejects(stat(f.directory), { code: "ENOENT" });
  }
});

test("backup refuses an active egress worker or a stopped database", async (t) => {
  for (const rows of [
    [
      { Service: "postgres", State: "running" },
      { Service: "egress", State: "running" },
    ],
    [{ Service: "postgres", State: "exited" }],
  ]) {
    const f = await fixture(t);
    await assert.rejects(
      executeBackup(
        { action: "backup", directory: f.directory },
        {
          repoRoot: f.repoRoot,
          run: async () => JSON.stringify(rows),
        },
      ),
      /Stop app and egress|Start only the target PostgreSQL/,
    );
    await assert.rejects(stat(f.directory), { code: "ENOENT" });
  }
});

test("restore rejects a symlinked backup entry before invoking Docker", async (t) => {
  const f = await fixture(t);
  await f.backup();
  f.calls.length = 0;
  const dump = path.join(f.directory, "database.dump");
  const external = path.join(f.temporary, "database.dump");
  await writeFile(external, await readFile(dump));
  await rm(dump);
  await symlink(external, dump);
  await assert.rejects(f.restore(), /regular files/);
  assert.equal(f.calls.length, 0);
});

test("backup refuses repository destinations, including parent-directory symlinks", async (t) => {
  const f = await fixture(t);
  const link = path.join(f.temporary, "link");
  await symlink(f.repoRoot, link);
  for (const directory of [path.join(f.repoRoot, "backup"), path.join(link, "backup")]) {
    await assert.rejects(
      executeBackup({ action: "backup", directory }, { run: f.run, repoRoot: f.repoRoot }),
      /outside the repository/,
    );
  }
  assert.equal(f.calls.length, 0);
});

test("backup fails without a completion checksum if an export command fails", async (t) => {
  const f = await fixture(t);
  const run = async (args, options) => {
    if (args.includes("pg_dump")) throw new Error("export failed");
    return f.run(args, options);
  };
  await assert.rejects(
    executeBackup({ action: "backup", directory: f.directory }, { run, repoRoot: f.repoRoot }),
    /export failed/,
  );
  await assert.rejects(stat(path.join(f.directory, "SHA256SUMS")), { code: "ENOENT" });
  await assert.rejects(f.backup(), { code: "EEXIST" });
});

test("archive validation rejects links, traversal, duplicate entries, corruption, and truncation", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.temporary, "archive.tar");
  const cases = [
    archive([{ name: "./link", type: "2" }]),
    archive([{ name: "./link", type: "1" }]),
    archive([{ name: "../escape" }]),
    archive([{ name: "/absolute" }]),
    archive([{ name: "./sub/file" }]),
    archive([{ name: "./\u00e1" }]),
    archive([{ name: "./same" }, { name: "./same" }]),
    archive().subarray(0, 512),
  ];
  const corrupt = archive([{ name: "./file" }]);
  corrupt[0] ^= 1;
  cases.push(corrupt);
  for (const buffer of cases) {
    await writeFile(file, buffer);
    await assert.rejects(validateArchive(file));
  }
});

test("archive validation explicitly rejects sizes beyond the ustar file limit", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.temporary, "oversized.tar");
  await writeFile(file, archive([{ name: "./large.mprec", declaredSize: 8 * 1024 ** 3 }]));
  await assert.rejects(validateArchive(file), /8 GiB minus 1 byte/);
  await writeFile(file, archive([{ name: "./large.mprec", declaredSize: 8 * 1024 ** 3 - 1 }]));
  await assert.rejects(validateArchive(file), /Truncated recordings archive payload/);
});

function withDescriptor(file, mode, use) {
  const fd = openSync(file, mode, 0o600);
  try { return use(fd); } finally { closeSync(fd); }
}

test("restore resumes an interrupted write and can retry after a database rollback", async (t) => {
  const { temporary } = await fixture(t);
  const volume = path.join(temporary, "volume"), file = path.join(temporary, "recordings.tar");
  await mkdir(volume);
  const data = "0123456789abcdef".repeat(12500);
  const contents = archive([
    { name: "./first", content: "finished" },
    { name: "./second", content: data },
    { name: "./third", content: "not yet written" },
  ]);
  const unpack = (mode) => withDescriptor(file, "r", (fd) => unpackRecordings(fd, volume, mode));
  await writeFile(file, contents.subarray(0, 70000));
  assert.throws(() => unpack(), /Truncated/);
  const partial = path.join(volume, "second");
  assert.equal((await stat(partial)).size, 65536);
  await writeFile(file, contents);
  assert.throws(() => unpack(), /EEXIST/);
  unpack("compare");
  assert.equal((await stat(partial)).size, 65536);
  assert.deepEqual((await readdir(volume)).sort(), ["first", "second"]);
  const inode = (await stat(partial)).ino;
  unpack("resume");
  assert.equal((await stat(partial)).ino, inode);
  assert.equal(await readFile(partial, "utf8"), data);
  assert.equal(await readFile(path.join(volume, "third"), "utf8"), "not yet written");
  const mtime = (await stat(partial)).mtimeMs;
  unpack("compare");
  unpack("resume");
  assert.equal((await stat(partial)).mtimeMs, mtime);
  assert.equal(await readFile(partial, "utf8"), data);
});

test("resume refuses unrelated, modified or linked files without touching the target", async (t) => {
  const { temporary } = await fixture(t);
  const volume = path.join(temporary, "volume"), file = path.join(temporary, "recordings.tar");
  await mkdir(volume);
  const external = path.join(temporary, "source"), dest = path.join(volume, "last");
  await writeFile(external, "abc", { mode: 0o600 });
  await writeFile(file, archive([{ name: "./first" }, { name: "./last", content: "abcdef" }]));
  const check = () => withDescriptor(file, "r", (fd) => unpackRecordings(fd, volume, "compare"));
  for (const [create, reason] of [
    [() => symlink(external, dest), /regular files/],
    [() => link(external, dest), /private/],
    [() => writeFile(dest, "abd", { mode: 0o600 }), /differ/],
    [() => writeFile(dest, "abcdefg", { mode: 0o600 }), /larger/],
    [() => mkdir(dest), /regular files/],
  ]) {
    await create();
    assert.throws(check, reason);
    assert.deepEqual(await readdir(volume), ["last"]);
    assert.equal(await readFile(external, "utf8"), "abc");
    await rm(dest, { recursive: true });
  }
  await writeFile(path.join(volume, "unrelated"), "keep");
  assert.throws(check, /absent from the backup/);
  assert.deepEqual(await readdir(volume), ["unrelated"]);
});

test("flat recordings round trip across tar blocks and write buffers with private modes", async (t) => {
  const { temporary } = await fixture(t);
  const from = path.join(temporary, "from"), to = path.join(temporary, "to");
  const output = path.join(temporary, "recordings.tar");
  await mkdir(from);
  await mkdir(to);
  const originals = new Map();
  for (const n of [0, 1, 511, 512, 513, 65535, 65536, 65537, 1048589]) {
    const name = n + ".mprec", data = Buffer.alloc(n, n % 251);
    originals.set(name, data);
    await writeFile(path.join(from, name), data);
  }
  withDescriptor(output, "wx", (fd) => packRecordings(from, fd));
  await validateArchive(output);
  const external = execFileSync("tar", ["-tf", output], { encoding: "utf8" });
  assert.deepEqual(external.trim().split("\n").sort(), [...originals.keys()].map((s) => "./" + s).sort());
  withDescriptor(output, "r", (fd) => unpackRecordings(fd, to));
  for (const [name, data] of originals) {
    const file = path.join(to, name);
    assert.deepEqual(await readFile(file), data);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
  assert.throws(() => withDescriptor(output, "r", (fd) => unpackRecordings(fd, to)), /EEXIST/);
});

test("legacy root entries and trailing zero blocks are accepted, symbolic links cannot be followed", async (t) => {
  const { temporary } = await fixture(t);
  const file = path.join(temporary, "previous.tar"), dir = path.join(temporary, "volume");
  const other = path.join(temporary, "untouched");
  await mkdir(dir);
  const entry = path.join(dir, "old.mprec");
  const previous = archive([{ name: "./", type: "5", content: "" }, { name: "./old.mprec", content: "original" }]);
  await writeFile(file, Buffer.concat([previous, Buffer.alloc(8192)]));
  await validateArchive(file);
  await writeFile(other, "safe");
  await symlink(other, entry);
  assert.throws(() => withDescriptor(file, "r", (fd) => unpackRecordings(fd, dir)), /EEXIST/);
  assert.equal(await readFile(other, "utf8"), "safe");
  assert.throws(() => withDescriptor(path.join(temporary, "refused.tar"), "wx", (fd) => packRecordings(dir, fd)), /flat regular files/);
  await rm(entry);
  withDescriptor(file, "r", (fd) => unpackRecordings(fd, dir));
  assert.equal(await readFile(entry, "utf8"), "original");
});

test("empty backups restore cleanly, nonzero padding and entries after the end are refused", async (t) => {
  const { temporary } = await fixture(t);
  const dir = path.join(temporary, "empty"), file = path.join(temporary, "empty.tar");
  await mkdir(dir);
  withDescriptor(file, "wx", (fd) => packRecordings(dir, fd));
  await validateArchive(file);
  withDescriptor(file, "r", (fd) => unpackRecordings(fd, dir));
  const damaged = archive([{ name: "./valid", content: "x" }]);
  damaged[513] = 1;
  await writeFile(file, damaged);
  await assert.rejects(validateArchive(file), /padding/);
  await writeFile(file, Buffer.concat([archive([]), archive()]));
  await assert.rejects(validateArchive(file), /terminator/);
});
