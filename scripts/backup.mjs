import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, openSync, closeSync } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { unpackRecordings } from "./recording-archive.mjs";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../", import.meta.url));
const names = ["database.dump", "recordings.tar"];
const inside = (root, value) => value === root || value.startsWith(`${root}${path.sep}`);
const ensure = (condition, message) => {
  if (!condition) throw new Error(message);
};

export function parseArguments(args) {
  const [action, directory, ...rest] = args;
  const resume = action === "restore" && rest.includes("--resume");
  if (resume) rest.splice(rest.indexOf("--resume"), 1);
  ensure(
    ["backup", "restore"].includes(action) && directory && path.isAbsolute(directory),
    "Usage: node scripts/backup.mjs backup|restore /absolute/directory [--project name] [--resume]",
  );
  ensure(
    rest.length === 0 ||
      (rest.length === 2 && rest[0] === "--project" && /^[a-z0-9][a-z0-9_-]*$/.test(rest[1])),
    "Invalid project argument",
  );
  return { action, directory, project: rest[1], ...(resume ? { resume } : {}) };
}

export async function runDocker(args, options = {}) {
  const descriptors = [];
  try {
    const input = options.inputFile ? openSync(options.inputFile, "r") : "ignore";
    if (typeof input === "number") descriptors.push(input);
    const output = options.outputFile ? openSync(options.outputFile, "wx", 0o600) : "pipe";
    if (typeof output === "number") descriptors.push(output);
    return await new Promise((resolve, reject) => {
      const child = spawn("docker", args, {
        cwd: options.cwd ?? repository,
        stdio: [input, output, "ignore"],
      });
      let stdout = "";
      child.stdout?.on("data", (chunk) => {
        stdout += chunk;
        if (stdout.length > 1024 * 1024) {
          child.kill("SIGTERM");
          reject(new Error("Docker response exceeded the output limit"));
        }
      });
      child.once("error", () => reject(new Error("Could not execute Docker")));
      const operation = args.find((arg) =>
        ["pg_restore", "pg_dump", "psql", "run", "config", "inspect", "ps", "volume"].includes(arg),
      );
      child.once("close", (code) =>
        code === 0
          ? resolve(stdout)
          : reject(
              new Error(
                `Docker command failed at ${operation ?? "startup"} (${code ?? "signal"}). Keep applications stopped and inspect the target before retrying.`,
              ),
            ),
      );
    });
  } finally {
    descriptors.forEach((descriptor) => closeSync(descriptor));
  }
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function validateArchive(file) {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    ensure(size >= 1024 && size % 512 === 0, "Invalid recordings archive length");
    unpackRecordings(handle.fd);
  } finally {
    await handle.close();
  }
}

// Send the same reviewed parser into the isolated volume container without
// mounting the checkout, the backup directory or any configuration files.
const archiveCode = await readFile(new URL("./recording-archive.mjs", import.meta.url), "utf8");
const exportFiles = archiveCode + '\npackRecordings("/recordings/encrypted", 1);';
const importFiles = archiveCode + '\nunpackRecordings(0, "/recordings/encrypted");';
const compareFiles = archiveCode + '\nunpackRecordings(0, "/recordings/encrypted", "compare");';
const resumeFiles = archiveCode + '\nunpackRecordings(0, "/recordings/encrypted", "resume");';
const emptyDatabase = `SELECT CASE WHEN
  EXISTS(SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) OR
  EXISTS(SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema') OR
  EXISTS(SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema') OR
  EXISTS(SELECT FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema')
  THEN 'nonempty' ELSE 'empty' END`;

export async function executeBackup(
  { action, directory, project, resume = false },
  { run = runDocker, repoRoot = repository } = {},
) {
  ensure(["backup", "restore"].includes(action), "Invalid action");
  ensure(typeof resume === "boolean" && (!resume || action === "restore"), "Only restores can be resumed");
  ensure(path.isAbsolute(directory), "Backup directory must be absolute");
  ensure(project === undefined || /^[a-z0-9][a-z0-9_-]*$/.test(project), "Invalid project argument");
  const root = await realpath(repoRoot);
  const canonical =
    action === "backup"
      ? path.join(await realpath(path.dirname(directory)), path.basename(directory))
      : await realpath(directory);
  ensure(!inside(root, canonical), "Backup directory must be outside the repository");
  const compose = [
    "compose",
    "--env-file",
    ".env",
    "-f",
    "infra/compose.production.yaml",
    ...(project ? ["-p", project] : []),
  ];
  const command = (args, options = {}) => run([...compose, ...args], { cwd: root, ...options });
  const cold = async () => {
    const output = await command(["--profile", "egress", "ps", "--all", "--format", "json"]);
    const trimmed = output.trim();
    const rows = !trimmed
      ? []
      : trimmed.startsWith("[")
        ? JSON.parse(trimmed)
        : trimmed.split("\n").map((row) => JSON.parse(row));
    ensure(
      rows.some((row) => row.Service === "postgres" && row.State === "running"),
      "Start only the target PostgreSQL service first",
    );
    ensure(
      !rows.some(
        (row) => ["app", "egress"].includes(row.Service) && !["exited", "created"].includes(row.State),
      ),
      "Stop app and egress before backup or restore",
    );
  };
  if (action === "restore") {
    const directoryStat = await lstat(canonical);
    ensure(
      directoryStat.isDirectory() && (directoryStat.mode & 0o077) === 0,
      "Backup directory must be private (mode 0700)",
    );
    ensure(
      (await lstat(path.join(canonical, "SHA256SUMS"))).isFile(),
      "Backup checksum list must be a regular file",
    );
    const checksums = await readFile(path.join(canonical, "SHA256SUMS"), "utf8");
    const lines = checksums.trim().split("\n");
    ensure(lines.length === names.length, "Invalid backup checksum list");
    for (const [index, name] of names.entries()) {
      const match = /^([a-f0-9]{64})  ([A-Za-z.]+)$/.exec(lines[index]);
      ensure(match && match[2] === name, "Invalid backup checksum list");
      ensure((await lstat(path.join(canonical, name))).isFile(), "Backup entries must be regular files");
      ensure(
        (await sha256(path.join(canonical, name))) === match[1],
        `Backup checksum mismatch: ${name}`,
      );
    }
    await validateArchive(path.join(canonical, "recordings.tar"));
  }
  await cold();
  if (action === "restore") {
    // A checksum confirms the saved bytes, not that they are a usable dump.
    // Reject an invalid dump before creating or extracting into a target volume.
    await command(["exec", "-T", "postgres", "pg_restore", "--list"], {
      inputFile: path.join(canonical, "database.dump"),
    });
  }
  // Resolve the prebuilt app image without writing interpolated configuration.
  const config = JSON.parse(await command(["config", "--format", "json"]));
  if (config.services?.app?.environment?.RECORDING_STORAGE === "s3")
    console.warn(
      "The recording bucket needs a separate snapshot. This command only transfers PostgreSQL and the local volume.",
    );
  const image = config.services?.app?.image ?? `${config.name}-app`;
  ensure(
    typeof image === "string" && image.length > 0 && image !== "undefined-app",
    "Could not resolve the prebuilt app image",
  );
  await run(["image", "inspect", "--format", "{{.Id}}", image], { cwd: root });
  // Do not reconcile the deployment's networks or pass its environment, raw
  // spool or keys to a one-off worker. Mount only this project's ciphertext.
  const name = config.volumes?.["encrypted-recordings"]?.name;
  ensure(name === config.name + "_encrypted-recordings", "Expected a project-owned ciphertext volume");
  const existing = (
    await run(["volume", "ls", "--quiet", "--filter", "name=^" + name + "$"], { cwd: root })
  ).trim();
  if (!existing) {
    ensure(action === "restore", "Missing ciphertext volume. Check the project name before backup.");
    await run(
      [
        "volume",
        "create",
        "--label",
        "com.docker.compose.project=" + config.name,
        "--label",
        "com.docker.compose.volume=encrypted-recordings",
        name,
      ],
      { cwd: root },
    );
  }
  const owner = (
    await run(
      [
        "volume",
        "inspect",
        "--format",
        '{{index .Labels "com.docker.compose.project"}}/{{index .Labels "com.docker.compose.volume"}}',
        name,
      ],
      { cwd: root },
    )
  ).trim();
  ensure(
    owner === config.name + "/encrypted-recordings",
    "Ciphertext volume does not belong to the selected project",
  );
  const volume = (entrypoint, args, options) =>
    run(
      [
        "run",
        "--rm",
        "-i",
        "--network",
        "none",
        "--pull",
        "never",
        "--read-only",
        "--security-opt",
        "no-new-privileges",
        "--cap-drop",
        "ALL",
        "--user",
        "node",
        "--mount",
        "type=volume,src=" +
          name +
          ",dst=/recordings/encrypted" +
          (action === "backup" || options?.readOnly ? ",readonly" : ""),
        "--entrypoint",
        entrypoint,
        image,
        ...args,
      ],
      { cwd: root, ...options },
    );
  if (action === "backup") {
    await mkdir(canonical, { mode: 0o700 });
    await command(
      [
        "exec",
        "-T",
        "postgres",
        "pg_dump",
        "-U",
        "meeting",
        "-d",
        "meeting",
        "-Fc",
        "--no-owner",
        "--no-acl",
      ],
      { outputFile: path.join(canonical, "database.dump") },
    );
    await volume("node", ["--input-type=module", "-e", exportFiles], {
      outputFile: path.join(canonical, "recordings.tar"),
    });
    await validateArchive(path.join(canonical, "recordings.tar"));
    await command(["exec", "-T", "postgres", "pg_restore", "--list"], {
      inputFile: path.join(canonical, "database.dump"),
    });
    await cold();
    const lines = await Promise.all(
      names.map(async (name) => `${await sha256(path.join(canonical, name))}  ${name}\n`),
    );
    await writeFile(path.join(canonical, "SHA256SUMS"), lines.join(""), { flag: "wx", mode: 0o600 });
  } else {
    const database = await command([
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "meeting",
      "-d",
      "meeting",
      "-X",
      "-A",
      "-t",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      emptyDatabase,
    ]);
    ensure(database.trim() === "empty", "Restore requires an empty target database");
    const inputFile = path.join(canonical, "recordings.tar");
    if (resume) {
      await volume("node", ["--input-type=module", "-e", compareFiles], { inputFile, readOnly: true });
    } else {
      const files = await volume("node", [
        "-e",
        "console.log(require('node:fs').readdirSync('/recordings/encrypted').length)",
      ], { readOnly: true });
      ensure(files.trim() === "0", "Restore requires an empty ciphertext volume");
    }
    await cold();
    await volume("node", ["--input-type=module", "-e", resume ? resumeFiles : importFiles], { inputFile });
    await cold();
    await command(
      [
        "exec",
        "-T",
        "postgres",
        "pg_restore",
        "-U",
        "meeting",
        "-d",
        "meeting",
        "--single-transaction",
        "--exit-on-error",
        "--no-owner",
        "--no-acl",
      ],
      { inputFile: path.join(canonical, "database.dump") },
    );
    await cold();
  }
  return canonical;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArguments(process.argv.slice(2));
    console.log(
      `${options.action === "backup" ? "Backup created" : "Restore completed"}: ${await executeBackup(options)}`,
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
