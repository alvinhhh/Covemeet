import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, copyFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("image scan retains every result, fails on findings/errors and verifies the download first", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "covemeet-image-security-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  const finding = {
    vulnerability: { id: "CVE-2026-12345", severity: "High", fix: { versions: ["2.0.1"] } },
    artifact: { name: "example-package", version: "2.0.0" },
  };
  const report = { matches: [finding, { ...finding, vulnerability: { ...finding.vulnerability, severity: "Low" } }] };
  const stubs = {
    curl: "exit 0",
    sha256sum: "cat >/dev/null\nexit ${FAIL_CHECKSUM:-0}",
    tar: 'cp "$STUB_GRYPE" "$4/grype"',
    git: "printf '%040d\\n' 1",
    docker: 'case "$5" in first) n=1;; second) n=2;; third) n=3;; *) exit 1;; esac\nprintf "sha256:%064d\\n" "$n"',
    grype: `printf "%s\\n" "$1" >> "$SCAN_LOG"\nprintf '%s\\n' '${JSON.stringify(report)}'\ncase "$1" in *1) exit 2;; *2) exit 7;; *) exit 0;; esac`,
  };
  for (const [name, source] of Object.entries(stubs))
    await writeFile(path.join(bin, name), `#!/bin/sh\n${source}\n`, { mode: 0o700 });
  const log = path.join(root, "scans.txt");
  const script = fileURLToPath(new URL("./ci-image-security.sh", import.meta.url));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_GRYPE: path.join(bin, "grype"), SCAN_LOG: log };
  const run = spawnSync("bash", [script, "first=first", "second=second", "third=third"], { cwd: root, env, encoding: "utf8" });
  assert.equal(run.status, 1, run.stderr);
  const expected = [1, 2, 3].map((n) => `docker:sha256:${String(n).padStart(64, "0")}`);
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n"), expected);
  assert.deepEqual(run.stdout.trim().split("\n").map((line) => JSON.parse(line)),
    ["first", "second", "third"].map((image) => ({ image, id: finding.vulnerability.id, severity: "High", artifact: finding.artifact, fix: finding.vulnerability.fix })));
  for (const [i, name] of ["first", "second", "third"].entries()) {
    const directory = path.join(root, "security-results/images");
    const metadata = JSON.parse(await readFile(path.join(directory, `${name}.image.json`), "utf8"));
    assert.equal(metadata.imageId, expected[i].slice("docker:".length));
    assert.equal(metadata.scannerExitCode, [2, 7, 0][i]);
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, `${name}.grype.json`), "utf8")), report);
  }
  const failed = spawnSync("bash", [script, "first=first"], { cwd: root, env: { ...env, FAIL_CHECKSUM: "1" }, encoding: "utf8" });
  assert.equal(failed.status, 1);
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n"), expected, "A failed checksum must prevent scanning");
});

test("reviewed source fingerprints match the declared file sets", () => {
  const repo = fileURLToPath(new URL("..", import.meta.url));
  for (const [files, expected] of [
    [".dockerignore Dockerfile package.json package-lock.json apps/api packages", "b3055a70f3a33e13c21b2854dc575c2ebca5f0110172854229b28ad6c35d709f"],
    [".dockerignore infra/sip.Dockerfile infra/sip/entrypoint.sh infra/compose.sip-test.yaml", "bca973354f107a44166736cce855c63c98a67d3a27a74433391ad21839468a8e"],
    [".dockerignore infra/asterisk.Dockerfile infra/asterisk infra/compose.sip-test.yaml", "1b11f2e396955268905b864010a090ce85fd97475c6b55ec884a3c94f47c4c8c"],
  ]) {
    const digest = spawnSync("bash", ["-c",
      `git ls-files -z -- ${files} | xargs -0 sha256sum | sha256sum`],
      { cwd: repo, encoding: "utf8" });
    assert.equal(digest.status, 0, digest.stderr);
    assert.equal(digest.stdout.split(" ")[0], expected);
  }

});

test("reviewed image VEX requires unchanged source and binaries; new findings still fail", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "covemeet-core-vex-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await mkdir(path.join(root, "security"));
  for (const [name, product] of [
    ["sip", "covemeet-sip:local"],
    ["asterisk", "covemeet-asterisk:local"],
  ]) {
    const vexFile = fileURLToPath(new URL(`../security/${name}-image.vex.json`, import.meta.url));
    await copyFile(vexFile, path.join(root, `security/${name}-image.vex.json`));
    const vex = JSON.parse(await readFile(vexFile, "utf8"));
    assert.equal(vex.statements.length, 22);
    assert.ok(vex.statements.every((statement) =>
      statement.status === "not_affected" && statement.products[0]["@id"] === product));
    const identifiers = ["CVE-2026-146837", "CVE-2026-146838", "CVE-2026-148636",
      "CVE-2026-119373", "CVE-2026-119374", "CVE-2026-119379",
      "CVE-2026-119586", "CVE-2026-151128", "CVE-2026-151129",
      "CVE-2026-154739", "CVE-2026-154740"];
    const additions = vex.statements.filter((statement) =>
      identifiers.includes(statement.vulnerability.name));
    assert.deepEqual(additions.map((statement) => statement.vulnerability.name).sort(), identifiers.sort());
    assert.ok(additions.every((statement) => statement.justification === "vulnerable_code_not_in_execute_path"));
  }

  const stubs = {
    curl: "exit 0",
    tar: 'if [ "$1" = -tf ]; then cat; else cp "$STUB_GRYPE" "$4/grype"; fi',
    git: 'case "$1" in rev-parse) printf "%040d\\n" 1;; ls-files) exit 0;; esac',
    sha256sum: `if [ "\${1:-}" = "--check" ]; then
  cat >/dev/null
  if [ "\${3:-}" = "--status" ]; then exit "\${BINARY_MISMATCH:-0}"; fi
  exit 0
fi
if [ "$#" -gt 0 ] && [ "$PWD" != "\${PWD%/modules}" ]; then
  for file do printf '%064d  %s\\n' 0 "$file"; done
  exit 0
fi
if [ "$#" -gt 0 ]; then
  [ "\${HASH_FAIL:-}" != "\${1##*/}" ] || exit 6
  case "\${1##*/}" in
      livekit-sip) digest=08c03ac65838e1d34b826922ce543e89575667b63d7093e9a74ba456dfa3b43c;;
      covemeet-sip-entrypoint) digest=a90205500fbd60bed950af82c7d798853365898b863efd132fa6259bf1e14a86;;
      libc.so.6) digest=c66a84daaeb6dc9e981282f22685037ba36914860f749c45dff6ab4273f4ffde;;
      libz.so.1) digest=6c13931760210e8b391b63a337dfe4071346c4ad6e3827694edb7b6989bb16dd;;
      libstdc++.so.6) digest=972bb2a18b71140dab0240f8a1f68ab3fb1d56bcd4c4f824a91b70888faf5a00;;
      libssl.so.3) digest=3a1d053113aa86882196c6d649222261e2e12cb5bc279a434952124cc4fcff20;;
      libcrypto.so.3) digest=95b6c56e628dbd98abd9b4a3c1b1e9784352d9209a05d29eb31e11aeb20178ab;;
      libpcre2-8.so.0) digest=92e9b4167f9bbc237ca8f5526d82ee99ec9f8dbd0270ef1dd0ab24e2217f48e3;;
      libasteriskssl.so.1) digest=691341bf6ce7819a31dfb69c140787864c85297512b82c897852efb1902ce4f1;;
      libasteriskpj.so.2) digest=ff6aca23eb116acbec553bdb10d1dd2e0da7a3a0737a04da1d409ee19bcda135;;
      libxml2.so.16) digest=621fb67b4f6f9acc78c7777d1937ce6baf7104be4a7726b28321c5c6f6e05c3a;;
      libedit.so.2) digest=4cde661dc336a1a835e605532086c629f6279a312374c91795215b8489ad4bcf;;
      libncurses.so.6) digest=7f7c057d4a04af01365ebf056a59521499ab4454783c4f7b74bce9f53b80b471;;
      libsqlite3.so.0) digest=317d80bf5d592f98a71e14d2330591d6a339f631f37c5977835af748a1f26715;;
      status)
        case "$KIND" in
          asterisk) digest=c66e850bbc980ba1c7d5060b722cca470f435cb2c5a0dae5085de2e014922c8a;;
          *) digest=b835b38e336b2b7e3558d7ce5bfb4e092c1a06f2cc6026458c47d54bc77d93ff;;
        esac;;
      *) exit 9;;
  esac
  if [ "\${BINARY_MISMATCH:-0}" = 1 ]; then digest=$(printf '%064d' 0); fi
  printf '%s  %s\\n' "$digest" "$1"
  exit 0
fi
contents=$(cat)
case "$contents" in
  *'  ./mod1.so'*)
    if [ "\${MODULE_DIGEST_MISMATCH:-0}" = 1 ]; then printf '%064d  -\\n' 0; else printf '%s  -\\n' 'c1a9709315cefaac8fed1deade32ab98dd11c3fc4938571108db5c4fe972027e'; fi;;
  *'./mod1.so'*)
    if [ "\${MODULE_NAMES_MISMATCH:-0}" = 1 ]; then printf '%064d  -\\n' 0; else printf '%s  -\\n' '5a7d51791c588f57ffeb5199c1b7173a54c374f23cb45860d40ec6421cb4e347'; fi;;
  *'secret-fixture'*) printf '%064d  -\\n' 0;;
  *) printf '%s  -\\n' "\${SOURCE_DIGEST}";;
esac`,
    readelf: `case "$1" in
  -h) if [ "\${NATIVE_ARCH_MISMATCH:-0}" = 1 ]; then printf '%s\\n' 'Machine: AArch64'; else printf '%s\\n' 'Machine: Advanced Micro Devices X86-64'; fi;;
  -d) if [ "\${NATIVE_DEP_MISMATCH:-0}" = 1 ]; then printf '%s\\n' 'NEEDED [libacl.so.1]'; else printf '%s\\n' 'NEEDED [libc.so.6]'; fi;;
  *) exit 1;;
esac`,
    nm: `[ "\${NATIVE_TOOL_FAIL:-0}" = 0 ] || exit 7
if [ "\${NATIVE_IMPORT_MISMATCH:-0}" = 1 ]; then printf '%s\\n' 'U strfmon@GLIBC_2.2.5'; fi`,
    docker: `case "$1" in
  image)
    case "$4" in
      *Config.Env*)
        if [ "\${LOCALE_OVERRIDE:-0}" = 1 ]; then printf '%s\\n' 'LANG=secret-fixture'; fi;;
      *Architecture*)
        [ "\${INSPECT_FAIL:-0}" = 0 ] || exit 8
        if [ "\${CONFIG_MISMATCH:-0}" = 1 ]; then printf '%s\\n' 'secret-fixture'; exit 0; fi
        case "\${KIND:-core}" in
          sip) printf '%s\\n' 'amd64||["/bin/sh","/usr/local/bin/covemeet-sip-entrypoint"]|null';;
          asterisk) printf '%s\\n' 'amd64|10001:10001|["/usr/sbin/asterisk","-f","-n","-C","/etc/asterisk/asterisk.conf"]|null';;
          *) printf '%s\\n' 'amd64|node|["node","apps/api/dist/index.js"]|null';;
        esac;;
      *) printf 'sha256:%064d\\n' 1;;
    esac;;
  export)
    [ "\${EXPORT_FAIL:-0}" = 0 ] || exit 7
    if [ "\${EMPTY_INVENTORY:-0}" = 0 ]; then echo var/lib/dpkg/status; fi
    echo "\${ADDED_FILE:-usr/bin/perl}";;
  create) printf '%s\\n' fixture-container;;
  cp)
    [ "$3" != "fixture-container:\${COPY_FAIL:-}" ] || exit 9
    case "$3" in
      *:/usr/lib/asterisk/modules)
        mkdir -p "$4"
        i=1
        while [ "$i" -le 303 ]; do : > "$4/mod$i.so"; i=$((i+1)); done
        : > "$4/func_version.so"
        if [ "\${MODULE_COUNT_MISMATCH:-0}" = 1 ]; then rm "$4/mod303.so"; fi;;
      *:/var/lib/dpkg/status) printf '%s\\n' 'Package: fixture-package' 'Version: 1.2.3' 'Description: secret-fixture' > "$4";;
      *) : > "$4";;
    esac;;
  rm) exit 0;;
  *) exit 1;;
esac`,
    grype: `printf '%s\\n' "$*" >> "$SCAN_LOG"
case " $* " in
  *" --vex "*)
    if [ "\${NEW_HIGH:-0}" = 1 ]; then
      printf '%s\\n' '{"matches":[{"vulnerability":{"id":"CVE-NEW","severity":"High"},"artifact":{"name":"new","version":"1"}}],"ignoredMatches":[{"vulnerability":{"id":"CVE-2026-146837"}}]}'
      exit 2
    fi
    printf '%s\\n' '{"matches":[],"ignoredMatches":[{"vulnerability":{"id":"CVE-2026-146837"}}]}'
    exit 0;;
  *)
    if [ "\${KIND:-core}" = core ]; then
      if [ "\${NEW_HIGH:-0}" = 1 ]; then
        printf '%s\\n' '{"matches":[{"vulnerability":{"id":"CVE-NEW","severity":"High"},"artifact":{"name":"new","version":"1"}}]}'
      elif [ "\${EMPTY_REPORT:-0}" = 1 ]; then
        printf '%s\\n' '{}'
      else
        printf '%s\\n' '{"matches":[]}'
      fi
      exit 0
    fi
    printf '%s\\n' '{"matches":[{"vulnerability":{"id":"CVE-2026-146837","severity":"High"},"artifact":{"name":"libc6","version":"1"}}]}'
    exit 2;;
esac`,
  };
  for (const [name, source] of Object.entries(stubs))
    await writeFile(path.join(bin, name), `#!/bin/sh\n${source}\n`, { mode: 0o700 });
  const script = fileURLToPath(new URL("./ci-image-security.sh", import.meta.url));
  const log = path.join(root, "scans.txt");
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_GRYPE: path.join(bin, "grype"),
    SCAN_LOG: log,
    SOURCE_DIGEST: "b3055a70f3a33e13c21b2854dc575c2ebca5f0110172854229b28ad6c35d709f",
  };
  const run = (extra = {}, target = "core=covemeet-core:generation-test") => spawnSync("bash", [script, target],
    { cwd: root, env: { ...env, ...extra }, encoding: "utf8" });

  const reviewed = run();
  assert.equal(reviewed.status, 0, reviewed.stderr);
  assert.doesNotMatch(await readFile(log, "utf8"), /--vex/);
  assert.equal(JSON.parse(await readFile(path.join(root, "security-results/images/core.image.json"), "utf8")).vexApplied, false);

  const changedSource = run({ SOURCE_DIGEST: "0".repeat(64) });
  assert.equal(changedSource.status, 1);
  assert.match(changedSource.stderr, /review is required/);
  assert.equal(JSON.parse(await readFile(path.join(root, "security-results/images/core.image.json"), "utf8")).vexApplied, false);

  const changedBinary = run({ BINARY_MISMATCH: "1" });
  assert.equal(changedBinary.status, 1);
  assert.equal(JSON.parse(await readFile(path.join(root, "security-results/images/core.image.json"), "utf8")).vexApplied, false);

  assert.equal(run({ EMPTY_REPORT: "1" }).status, 1);
  const newHigh = run({ NEW_HIGH: "1" });
  assert.equal(newHigh.status, 1);
  assert.match(newHigh.stdout, /CVE-NEW/);
  assert.equal(JSON.parse(await readFile(path.join(root, "security-results/images/core.image.json"), "utf8")).vexApplied, false);

  for (const [name, digest] of [
    ["sip", "bca973354f107a44166736cce855c63c98a67d3a27a74433391ad21839468a8e"],
    ["asterisk", "1b11f2e396955268905b864010a090ce85fd97475c6b55ec884a3c94f47c4c8c"],
  ]) {
    const result = run({ KIND: name, SOURCE_DIGEST: digest }, `${name}=covemeet-${name}:local`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(await readFile(path.join(root, `security-results/images/${name}.image.json`), "utf8")).vexApplied, true);
    const changed = run({ KIND: name, SOURCE_DIGEST: digest, BINARY_MISMATCH: "1" },
      `${name}=covemeet-${name}:local`);
    assert.equal(changed.status, 1);
    assert.equal(JSON.parse(await readFile(path.join(root, `security-results/images/${name}.image.json`), "utf8")).vexApplied, false);
    if (name === "asterisk") {
      const newNativeImport = run({ KIND: name, SOURCE_DIGEST: digest, NATIVE_IMPORT_MISMATCH: "1" },
        `${name}=covemeet-${name}:local`);
      assert.equal(newNativeImport.status, 1);
      assert.equal(JSON.parse(await readFile(path.join(root, `security-results/images/${name}.image.json`), "utf8")).vexApplied, false);
    }
  }
  const diagnosticPath = path.join(root, "security-results/images/asterisk.vex-gate.tsv");
  const diagnosticRows = async () => new Map((await readFile(diagnosticPath, "utf8")).trim().split("\n").slice(1)
    .map(line => { const [name, expected, actual, passed] = line.split("\t"); return [name, { expected, actual, passed }]; }));
  const asteriskEnv = { KIND: "asterisk", SOURCE_DIGEST: "1b11f2e396955268905b864010a090ce85fd97475c6b55ec884a3c94f47c4c8c" };
  assert.equal(run(asteriskEnv, "asterisk=covemeet-asterisk:local").status, 0);
  const validRows = await diagnosticRows();
  assert.equal(validRows.get("module-count").actual, "304");
  assert.equal(validRows.get("module-binaries-sha256").passed, "true");
  assert.equal(validRows.get("sha256:/var/lib/dpkg/status").passed, "true");
  assert.equal(await readFile(path.join(root, "security-results/images/asterisk.packages.tsv"), "utf8"), "fixture-package\t1.2.3\n");
  assert.equal((await readFile(path.join(root, "security-results/images/asterisk.module-names.txt"), "utf8")).trim().split("\n").length, 304);
  assert.equal((await readFile(path.join(root, "security-results/images/asterisk.module-sha256.txt"), "utf8")).trim().split("\n").length, 303);
  for (const [extra, predicate, actual] of [
    [{ SOURCE_DIGEST: "0".repeat(64) }, "source-sha256", "0".repeat(64)],
    [{ CONFIG_MISMATCH: "1" }, "launch-config-sha256", "0".repeat(64)],
    [{ INSPECT_FAIL: "1" }, "image-inspect-exit", "8"],
    [{ LOCALE_OVERRIDE: "1" }, "locale-or-perl-overrides", "present"],
    [{ EXPORT_FAIL: "1" }, "filesystem-inventory-exit", "7"],
    [{ EMPTY_INVENTORY: "1" }, "perl-loader-or-sqlite-shell", "incomplete"],
    [{ ADDED_FILE: "usr/bin/sqlite3" }, "perl-loader-or-sqlite-shell", "present"],
    [{ ADDED_FILE: "usr/share/perl/Module/Load.pm" }, "perl-loader-or-sqlite-shell", "present"],
    [{ COPY_FAIL: "/usr/lib/x86_64-linux-gnu/libsqlite3.so.0" }, "copy:/usr/lib/x86_64-linux-gnu/libsqlite3.so.0", "9"],
    [{ COPY_FAIL: "/var/lib/dpkg/status" }, "copy:/var/lib/dpkg/status", "9"],
    [{ HASH_FAIL: "libc.so.6" }, "hash-exit:/usr/lib/x86_64-linux-gnu/libc.so.6", "6"],
    [{ BINARY_MISMATCH: "1" }, "sha256:/var/lib/dpkg/status", "0".repeat(64)],
    [{ MODULE_COUNT_MISMATCH: "1" }, "module-count", "303"],
    [{ MODULE_NAMES_MISMATCH: "1" }, "module-names-sha256", "0".repeat(64)],
    [{ MODULE_DIGEST_MISMATCH: "1" }, "module-binaries-sha256", "0".repeat(64)],
    [{ NATIVE_ARCH_MISMATCH: "1" }, "amd64:asterisk", "1"],
    [{ NATIVE_TOOL_FAIL: "1" }, "nm:asterisk", "7"],
    [{ NATIVE_IMPORT_MISMATCH: "1" }, "forbidden-imports:func_version.so", "present"],
    [{ NATIVE_DEP_MISMATCH: "1" }, "forbidden-dependencies:func_version.so", "0"],
  ]) {
    const failed = run({ ...asteriskEnv, ...extra }, "asterisk=covemeet-asterisk:local");
    assert.equal(failed.status, 1, `${predicate}: ${failed.stderr}`);
    const rows = await diagnosticRows();
    assert.equal(rows.get(predicate)?.actual, actual, predicate);
    assert.equal(rows.get(predicate)?.passed, "false", predicate);
    if (predicate === "source-sha256") {
      await assert.rejects(access(path.join(root, "security-results/images/asterisk.packages.tsv")), { code: "ENOENT" });
      await assert.rejects(access(path.join(root, "security-results/images/asterisk.module-sha256.txt")), { code: "ENOENT" });
    }
    assert.doesNotMatch(await readFile(diagnosticPath, "utf8"), /secret-fixture/);
    assert.equal(JSON.parse(await readFile(path.join(root, "security-results/images/asterisk.image.json"), "utf8")).vexApplied, false);
    assert.doesNotMatch((await readFile(log, "utf8")).trim().split("\n").at(-1), /--vex/);
  }
  assert.match(await readFile(path.join(root, "security-results/images/asterisk.asterisk.dependencies.txt"), "utf8"), /libacl/);
  assert.match(await readFile(path.join(root, "security-results/images/asterisk.func_version.so.dependencies.txt"), "utf8"), /libacl/);

});
