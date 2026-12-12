import type { TestContext } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Transporter } from "nodemailer";
import nodemailer from "../../../packages/mail/test/nodemailer.js";
import {
  LocalKeyProvider,
  encryptRecording,
} from "@meeting-platform/recording";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/server.js";
import { RecordingService } from "../src/recordings.js";
import {
  MemoryStore,
  type Meeting,
  type Recording,
  type Store,
} from "../src/store.js";
import { digest } from "../src/security.js";
import type { Media } from "../src/media.js";

export const origin = "http://localhost:5173";
export const creationKey =
  "test-recording-creation-key-more-than-32-characters";

export async function fixture(
  t: TestContext,
  status = "ready",
  payloadBytes = 80_000,
  store: Store = new MemoryStore(),
  code = "TESTRECORDINGMEETINGCODE123",
) {
  const directory = await mkdtemp(
    path.join(tmpdir(), "meeting-recording-service-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, "raw"), { mode: 0o700 });
  await mkdir(path.join(directory, "encrypted"), { mode: 0o700 });
  const key = randomBytes(32);
  const config = loadConfig({
    NODE_ENV: "test",
    EDITION: "self-hosted",
    SESSION_SECRET: "test-recording-session-secret-more-than-32-characters",
    CREATION_KEY: creationKey,
    SITE_ORIGIN: origin,
    RECORDING_ENABLED: "true",
    RECORDING_DIR: directory,
    RECORDING_KEK: key.toString("base64"),
    LIVEKIT_API_KEY: "test-key",
    LIVEKIT_API_SECRET: "test-media-secret",
    LIVEKIT_URL: "http://127.0.0.1:1",
    SMTP_HOST: "unused.test",
    SMTP_FROM: "test@example.test",
  });
  const emails: Record<string, any>[] = [];
  const mail = {
    sendMail: async (message: Record<string, any>) => {
      emails.push(message);
      return { messageId: "test" };
    },
    close() {},
  } as unknown as Transporter;
  const recording: Recording = {
    id: randomUUID(),
    status,
    createdAt: Date.now(),
    egressId: "test-egress-id",
  };
  const hostSession = randomBytes(32).toString("base64url");
  const guestSession = randomBytes(32).toString("base64url");
  const participant = {
    status: "admitted" as const,
    audioAllowed: true,
    videoAllowed: true,
    mediaVersion: 1,
    expiresAt: Date.now() + 60_000,
    ipHash: "",
    deviceHash: "",
    breakoutId: null,
  };
  const meeting: Meeting = {
    id: randomUUID(),
    code,
    room: `m_${randomUUID()}`,
    title: "Recording test",
    mode: "meeting",
    locked: false,
    ended: false,
    recordingAllowed: true,
    createdAt: Date.now(),
    revision: 1,
    passwordHash: "unused",
    hostTokenExpiresAt: 0,
    participants: [
      {
        ...participant,
        id: randomUUID(),
        name: "Host",
        role: "host",
        tokenHash: digest(hostSession),
      },
      {
        ...participant,
        id: randomUUID(),
        name: "Guest",
        role: "participant",
        tokenHash: digest(guestSession),
      },
    ],
    bans: { ip: [], device: [] },
    breakouts: [],
    messages: [],
    recordings: [recording],
    hostEmail: "host@example.test",
    hostEmailVerified: true,
  };
  const plaintext = Buffer.concat([
    Buffer.from("synthetic recording payload\n"),
    Buffer.alloc(payloadBytes, 42),
  ]);
  const raw = path.join(directory, "raw", `${recording.id}.mp4`);
  const encrypted = path.join(directory, "encrypted", `${recording.id}.mprec`);
  await writeFile(raw, plaintext, { mode: 0o600 });
  const provider = new LocalKeyProvider({ keyId: "operator-kek-v1", key });
  recording.metadata = await encryptRecording(
    raw,
    encrypted,
    {
      tenantId: "installation",
      meetingId: meeting.id,
      recordingId: recording.id,
    },
    provider,
  );
  provider.destroy();
  key.fill(0);
  if (status === "ready") await unlink(raw);
  await store.create(meeting);
  const service = new RecordingService(config, store, mail);
  async function link() {
    const result = await service.link(meeting, recording.id);
    const token = new URL(result.url).hash.slice(1);
    const password = /^Password: (.+)$/m.exec(emails.at(-1)!.text)![1]!;
    return { ...result, token, password };
  }
  async function collect(token: string, password: string) {
    const stream = await service.download(meeting, recording, token, password);
    const parts: Buffer[] = [];
    for await (const chunk of stream) parts.push(Buffer.from(chunk));
    return Buffer.concat(parts);
  }
  const endedRooms: string[] = [];
  const media: Media = {
    available: true,
    sendReaction: async () => {},
    token: async () => "unused",
    remove: async () => {},
    end: async (meeting) => {
      endedRooms.push(meeting.code);
    },
    close() {},
  };
  async function app() {
    // Transports are created per send. Keep this factory stub for the test's
    // entire request lifecycle so no fixture opens an SMTP socket.
    t.mock.method(nodemailer, "createTransport", () => mail);
    const server = await createApp(config, store, media);
    t.after(() => server.close());
    return server;
  }
  return {
    config,
    store,
    service,
    mail,
    emails,
    meeting,
    recording,
    plaintext,
    raw,
    encrypted,
    hostSession,
    guestSession,
    link,
    collect,
    app,
    endedRooms,
  };
}

export function gateSecondFrameRead(store: Store, code: string) {
  const get = store.get.bind(store);
  const debit = store.debitRecordingDownload.bind(store);
  let debitCompleted = false;
  let frameReads = 0;
  let release!: () => void;
  let enter!: () => void;
  let unavailable = false;
  const entered = new Promise<void>((resolve) => (enter = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  store.debitRecordingDownload = async (...args) => {
    await debit(...args);
    if (args[0] === code) debitCompleted = true;
  };
  store.get = async (currentCode) => {
    if (currentCode === code && debitCompleted && ++frameReads === 2) {
      // Count frame checks after debit, independent of hosted or legacy preflight reads.
      enter();
      await gate;
      if (unavailable) throw new Error("Synthetic shared-store outage");
    }
    return get(currentCode);
  };
  return {
    entered,
    release,
    fail: () => (unavailable = true),
    restore: () => {
      store.get = get;
      store.debitRecordingDownload = debit;
    },
  };
}
