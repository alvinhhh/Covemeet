import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// The test peer needs the glibc build of WebRTC. Compare the files that
// implement each meeting operation, including the installed lockfile.
const probe = String.raw`
  const fs = require("node:fs"), crypto = require("node:crypto");
  if (process.getuid() !== 1000) throw new Error("Unexpected runtime user");
  for (const name of ["argon2", "livekit-server-sdk", "ws", "pg"]) require(name);
  if (process.argv[1] === "peer") require("@livekit/rtc-node");
  else if (fs.existsSync("/app/node_modules/@livekit/rtc-node") ||
    fs.existsSync("/bin/sh")) throw new Error("Unexpected test dependencies or shell in API");
  const hash = crypto.createHash("sha256");
  function add(file) {
    const info = fs.lstatSync(file);
    if (info.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) add(file + "/" + child);
    } else {
      if (!info.isFile()) throw new Error("Expected ordinary application files");
      hash.update(JSON.stringify([file, info.size])).update(fs.readFileSync(file));
    }
  }
  add("package.json");
  add("package-lock.json");
  for (const name of ["apps/api", "packages/mail", "packages/recording"]) {
    add(name + "/package.json");
    add(name + "/dist");
  }
  add("apps/web/dist");
  console.log(hash.digest("hex"));
`;
const execute = promisify(execFile);
export async function verifyApplication(
  apiImage,
  fixtureImage,
  env = process.env,
) {
  assert.notEqual(apiImage, fixtureImage);
  const values = [];
  for (const [role, image] of [
    ["api", apiImage],
    ["peer", fixtureImage],
  ]) {
    assert.match(image, /^sha256:[a-f0-9]{64}$/);
    const { stdout } = await execute(
      "docker",
      [
        "run",
        "--rm",
        "--pull",
        "never",
        "--network",
        "none",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=16m",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        "512m",
        "--cpus",
        "1",
        "--entrypoint",
        "node",
        image,
        "-e",
        probe,
        role,
      ],
      { env, timeout: 30_000, maxBuffer: 8192 },
    );
    assert.match(stdout.trim(), /^[a-f0-9]{64}$/);
    values.push(stdout.trim());
  }
  assert.equal(
    values[0],
    values[1],
    "The API and native test image contain different application builds",
  );
  return values[0];
}
