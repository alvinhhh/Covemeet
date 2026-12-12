import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { Transporter } from "nodemailer";
import { EgressInfo, EgressStatus } from "livekit-server-sdk";
import {
  LocalKeyProvider,
  decryptRecordingToStream,
  encryptRecording,
} from "@meeting-platform/recording";
import { loadConfig } from "../src/config.js";
import { RecordingService, type RecorderClient } from "../src/recordings.js";
import { PgStore, type Meeting, type Recording } from "../src/store.js";
import { HttpError } from "../src/security.js";
import { fixture, gateSecondFrameRead } from "./recording-fixture.js";

// Only the disposable, loopback PostgreSQL fixture is permitted.
const databaseUrl =
  process.env.RECORDING_TEST_DATABASE_URL ??
  process.env.PHONE_TEST_DATABASE_URL;
function fixtureUrl() {
  const url = new URL(databaseUrl!);
  assert.ok(
    ["127.0.0.1", "localhost", "phone-postgres"].includes(url.hostname),
  );
  assert.equal(url.pathname, "/covemeet_phone_test");
  return databaseUrl!;
}

test(
  "a self-hosted PostgreSQL download stops its next frame after another worker revokes it",
  { skip: !databaseUrl, timeout: 15000 },
  async (t) => {
    const first = new PgStore(fixtureUrl());
    const second = new PgStore(fixtureUrl());
    const code = randomUUID();
    t.after(async () => {
      try {
        await first.pool.query("DELETE FROM meetings WHERE code=$1", [code]);
      } finally {
        await Promise.all([first.close(), second.close()]);
      }
    });
    await first.init();
    const f = await fixture(t, "ready", 2 * 1024 * 1024 + 17, first, code);
    assert.equal(f.config.edition, "self-hosted");
    assert.equal((await second.get(code))!.hosted, undefined);
    const revoker = new RecordingService(f.config, second, f.mail);
    const { token, password } = await f.link();
    const gate = gateSecondFrameRead(first, code);
    t.after(() => {
      gate.release();
      gate.restore();
    });
    const stream = await f.service.download(
      f.meeting,
      f.recording,
      token,
      password,
    );
    t.after(() => {
      stream.destroy();
    });
    const frames = stream[Symbol.asyncIterator]();
    const firstFrame = await frames.next();
    assert.equal(firstFrame.done, false);
    assert.deepEqual(firstFrame.value, f.plaintext.subarray(0, 1024 * 1024));
    const next = frames.next();
    await Promise.race([
      gate.entered,
      next.then(() =>
        assert.fail("Second plaintext frame escaped authorization"),
      ),
    ]);
    try {
      await revoker.revoke((await second.get(code))!, f.recording.id);
      assert.equal(await revoker.findToken(token, code), null);
    } finally {
      gate.release();
    }
    await assert.rejects(
      next,
      (error: unknown) => error instanceof HttpError && error.status === 403,
    );
    assert.equal(stream.destroyed, true);
  },
);

test(
  "PostgreSQL recording ownership releases after owner process death",
  { skip: !databaseUrl, timeout: 15000 },
  async (t) => {
    const store = new PgStore(fixtureUrl());
    t.after(() => store.close());
    const code = randomUUID(),
      id = randomUUID();
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
    import { PgStore } from './apps/api/src/store.ts';
    const store = new PgStore(process.env.RECORDING_TEST_DATABASE_URL);
    await store.withRecordingLock(process.env.RECORDING_TEST_CODE, process.env.RECORDING_TEST_ID, async () => {
      process.send('owned');
      await new Promise(() => {});
    });
  `,
      ],
      {
        cwd: path.resolve(import.meta.dirname, "../../.."),
        env: {
          ...process.env,
          RECORDING_TEST_DATABASE_URL: databaseUrl!,
          RECORDING_TEST_CODE: code,
          RECORDING_TEST_ID: id,
        },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    });
    let childError = "";
    child.stderr?.on("data", (chunk) => {
      childError += chunk;
    });
    await Promise.race([
      once(child, "message"),
      once(child, "exit").then(() => {
        throw new Error(`Owner failed before lock acquisition: ${childError}`);
      }),
    ]);
    assert.deepEqual(
      await store.withRecordingLock(code, id, async () =>
        assert.fail("Second process acquired a live owner's lock"),
      ),
      { acquired: false },
    );
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    let acquired = false;
    for (let attempt = 0; attempt < 20 && !acquired; attempt++) {
      acquired = (
        await store.withRecordingLock(code, id, async (lock) => lock.check())
      ).acquired;
      if (!acquired) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(
      acquired,
      true,
      "Process death must release recording ownership without manual lease expiry",
    );
  },
);

test(
  "two PostgreSQL workers issue and deliver only one automatic recording link",
  { skip: !databaseUrl, timeout: 15000 },
  async (t) => {
    const first = new PgStore(fixtureUrl());
    const second = new PgStore(fixtureUrl());
    await first.init();
    const code = randomUUID();
    const id = randomUUID();
    t.after(async () => {
      await first.pool.query("DELETE FROM meetings WHERE code=$1", [code]);
      await first.close();
      await second.close();
    });
    const config = loadConfig({
      NODE_ENV: "test",
      SESSION_SECRET:
        "recording-delivery-session-secret-more-than-32-characters",
      RECORDING_ENABLED: "false",
      RECORDING_KEK: randomBytes(32).toString("base64"),
      SMTP_HOST: "unused.test",
      SMTP_FROM: "test@example.test",
    });
    const meeting: Meeting = {
      id: randomUUID(),
      code,
      room: randomUUID(),
      title: "Delivery fixture",
      mode: "meeting",
      locked: false,
      ended: false,
      recordingAllowed: false,
      createdAt: Date.now(),
      revision: 1,
      passwordHash: "unused",
      hostTokenExpiresAt: 0,
      participants: [],
      bans: { ip: [], device: [] },
      breakouts: [],
      messages: [],
      hostEmail: "host@example.test",
      hostEmailVerified: true,
      recordings: [
        {
          id,
          status: "ready",
          createdAt: Date.now(),
          readyAt: Date.now(),
          autoLinkPending: true,
        },
      ],
    };
    await first.create(meeting);
    const sent: Record<string, any>[] = [];
    const mail = {
      sendMail: async (message: Record<string, any>) => {
        sent.push(message);
        return { messageId: "synthetic" };
      },
    } as unknown as Transporter;
    const workers = [
      new RecordingService(config, first, mail),
      new RecordingService(config, second, mail),
    ];
    const snapshot = (await first.get(code))!;
    await Promise.all(
      workers.map((worker) => worker.reconcileDelivery(snapshot)),
    );
    await workers[1]!.reconcileDelivery((await second.get(code))!);
    const row = (await second.get(code))!.recordings[0]!;
    assert.equal(sent.length, 1);
    assert.equal(row.autoLinkPending, false);
    assert.ok(row.delivery?.sentAt);
    assert.equal(row.delivery?.password, undefined);
    assert.ok(row.tokenHash && row.passwordHash);
  },
);

test(
  "PostgreSQL connection loss fences a stale encryptor and preserves the winning output",
  { skip: !databaseUrl, timeout: 15000 },
  async (t) => {
    const first = new PgStore(fixtureUrl()),
      second = new PgStore(fixtureUrl());
    await first.init();
    let meetingCode: string | undefined;
    let release: (() => void) | undefined;
    let work: Promise<void> | undefined;
    t.after(async () => {
      release?.();
      await work;
      if (meetingCode)
        await second.pool.query("DELETE FROM meetings WHERE code=$1", [
          meetingCode,
        ]);
      await first.close();
      await second.close();
    });
    const directory = await mkdtemp(path.join(tmpdir(), "recording-postgres-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await mkdir(path.join(directory, "raw"), { mode: 0o700 });
    await mkdir(path.join(directory, "encrypted"), { mode: 0o700 });
    const config = loadConfig({
      NODE_ENV: "test",
      SESSION_SECRET: "recording-test-session-secret-over-32-characters",
      RECORDING_ENABLED: "true",
      RECORDING_KEK: randomBytes(32).toString("base64"),
      RECORDING_DIR: directory,
      LIVEKIT_API_KEY: "test-key",
      LIVEKIT_API_SECRET: "test-secret",
      SMTP_HOST: "unused.test",
    });
    const recording = {
      id: randomUUID(),
      status: "recording",
      egressId: "test-egress-id",
      createdAt: Date.now(),
    };
    const meeting: Meeting = {
      id: randomUUID(),
      code: randomUUID(),
      room: randomUUID(),
      title: "Ownership fixture",
      mode: "meeting",
      locked: false,
      ended: false,
      recordingAllowed: true,
      createdAt: Date.now(),
      revision: 1,
      passwordHash: "unused",
      hostTokenExpiresAt: 0,
      participants: [],
      bans: { ip: [], device: [] },
      breakouts: [],
      messages: [],
      recordings: [recording],
    };
    await first.create(meeting);
    meetingCode = meeting.code;
    const plaintext = Buffer.from("Isolated recording ownership fixture");
    const raw = path.join(directory, "raw", `${recording.id}.mp4`);
    await writeFile(raw, plaintext, { mode: 0o600 });
    const client = {
      listEgress: async () => [
        new EgressInfo({
          egressId: recording.egressId,
          status: EgressStatus.EGRESS_COMPLETE,
        }),
      ],
    } as unknown as RecorderClient;
    const owner = new RecordingService(
      config,
      first,
      {} as Transporter,
      client,
    );
    const successor = new RecordingService(
      config,
      second,
      {} as Transporter,
      client,
    );
    let entered!: () => void,
      ownerPid = 0;
    const pending = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    first.pool.on("acquire", (connection) => {
      ownerPid = (connection as any).processID;
    });
    const own = first.withRecordingLock.bind(first);
    first.withRecordingLock = (code, id, fn) =>
      own(code, id, (lock) =>
        fn({
          ...lock,
          change: async (change) => {
            const row = (await lock.get())?.recordings.find(
              (entry) => entry.id === recording.id,
            );
            // Terminal capture now commits encrypting before file work. Pause
            // only the later metadata commit, after its immutable output exists.
            if (row?.status === "encrypting" && !row.metadata) {
              entered();
              await blocked;
            }
            return lock.change(change);
          },
        }),
      );
    const stale = await second.get(meeting.code);
    work = owner.reconcile(stale!);
    await pending;
    assert.equal((await readdir(path.join(directory, "encrypted"))).length, 1);
    await successor.reconcile(stale!);
    assert.equal(
      (await readdir(path.join(directory, "encrypted"))).length,
      1,
      "Live ownership prevents another encryption attempt",
    );
    assert.ok(ownerPid > 0);
    // With the default zero timeout PostgreSQL only confirms signal delivery;
    // the successor must wait for the old session's advisory lock to be released.
    const terminated = await second.pool.query(
      "SELECT pg_terminate_backend($1, 5000) AS terminated",
      [ownerPid],
    );
    assert.equal(terminated.rows[0]?.terminated, true);
    await successor.reconcile(stale!);
    const winner = (await second.get(meeting.code))!.recordings[0]!;
    assert.equal(winner.status, "ready");
    assert.ok(winner.ciphertextId);
    const ciphertext = path.join(
      directory,
      "encrypted",
      `${winner.id}.${winner.ciphertextId}.mprec`,
    );
    const before = await readFile(ciphertext);
    release!();
    await work;
    assert.deepEqual(
      (await second.get(meeting.code))!.recordings[0]!.metadata,
      winner.metadata,
    );
    assert.deepEqual(await readFile(ciphertext), before);
    assert.equal(
      (await readdir(path.join(directory, "encrypted"))).length,
      2,
      "The stale output remains an orphan, never a replacement for the winner",
    );
    await assert.rejects(access(raw));
    const provider = new LocalKeyProvider({
      keyId: "operator-kek-v1",
      key: Buffer.from(config.recordingKek, "base64"),
    });
    t.after(() => provider.destroy());
    const chunks: Buffer[] = [];
    for await (const chunk of await decryptRecordingToStream(
      ciphertext,
      winner.metadata,
      {
        tenantId: "installation",
        meetingId: meeting.id,
        recordingId: winner.id,
      },
      provider,
    ))
      chunks.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(chunks), plaintext);
  },
);
