import assert from "node:assert/strict";
import test from "node:test";
import {
  acquirePreviewTrack,
  deviceError,
  observePreviewDevices,
} from "../src/device-check.tsx";

const track = () => ({
  stops: 0,
  detaches: 0,
  stop() {
    this.stops++;
  },
  detach() {
    this.detaches++;
  },
});

test("canceled permission request closes a late track without exposing it", async () => {
  const controller = new AbortController();
  const late = track();
  let resolve!: (value: typeof late) => void;
  const result = acquirePreviewTrack(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
    controller.signal,
  );
  controller.abort();
  resolve(late);
  assert.equal(await result, undefined);
  assert.equal(late.stops, 1);
  assert.equal(late.detaches, 1);
});

test("stopping, switching or unmounting releases an acquired preview exactly once", async () => {
  const controller = new AbortController();
  const local = track();
  assert.equal(
    await acquirePreviewTrack(async () => local, controller.signal),
    local,
  );
  assert.equal(local.stops, 0);
  controller.abort();
  controller.abort();
  assert.equal(local.stops, 1);
  assert.equal(local.detaches, 1);
});

test("an abandoned test neither starts capture nor surfaces late permission errors", async () => {
  const controller = new AbortController();
  controller.abort();
  assert.equal(
    await acquirePreviewTrack(async () => {
      throw new Error("must not acquire");
    }, controller.signal),
    undefined,
  );
  const pending = new AbortController();
  let reject!: (error: Error) => void;
  const result = acquirePreviewTrack(
    () =>
      new Promise<ReturnType<typeof track>>((_resolve, fail) => {
        reject = fail;
      }),
    pending.signal,
  );
  pending.abort();
  reject(new DOMException("Private device details", "NotAllowedError"));
  assert.equal(await result, undefined);
  await assert.rejects(
    acquirePreviewTrack(async () => {
      throw new DOMException("Denied", "NotAllowedError");
    }, new AbortController().signal),
    { name: "NotAllowedError" },
  );
  assert.match(
    deviceError(
      new DOMException("Private device details", "NotAllowedError"),
      "audio",
    ),
    /Microphone permission was denied/,
  );
  assert.match(
    deviceError(
      new DOMException("Private device details", "OverconstrainedError"),
      "video",
    ),
    /Choose another device/,
  );
  assert.doesNotMatch(
    deviceError(new Error("Private device details"), "audio"),
    /Private device/,
  );
});

test("preview device changes discard enumeration results from before the latest change", async () => {
  const events = new EventTarget();
  const pending: {
    resolve: (devices: MediaDeviceInfo[]) => void;
    reject: (error: Error) => void;
  }[] = [];
  const media = Object.assign(events, {
    enumerateDevices: () =>
      new Promise<MediaDeviceInfo[]>((resolve, reject) => {
        pending.push({ resolve, reject });
      }),
  });
  const input = (deviceId: string, kind: MediaDeviceKind = "audioinput") =>
    ({ deviceId, kind }) as MediaDeviceInfo;
  const updates: string[][] = [];
  const stop = observePreviewDevices(media, (devices) =>
    updates.push(devices.map((device) => device.deviceId)),
  );
  assert.equal(pending.length, 1);
  events.dispatchEvent(new Event("devicechange"));
  pending[1].resolve([
    input("new-mic"),
    input("camera", "videoinput"),
    input("speaker", "audiooutput"),
    input(""),
  ]);
  await Promise.resolve();
  assert.deepEqual(updates, [["new-mic", "camera"]]);
  pending[0].resolve([input("removed-mic")]);
  await Promise.resolve();
  assert.deepEqual(updates, [["new-mic", "camera"]]);

  events.dispatchEvent(new Event("devicechange"));
  events.dispatchEvent(new Event("devicechange"));
  pending[3].reject(new DOMException("Denied", "NotAllowedError"));
  pending[2].resolve([input("stale-mic")]);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(
    updates,
    [["new-mic", "camera"]],
    "a denied refresh must not let an older result replace the current list",
  );
  stop();
});

test("stopping preview device observation ignores late results and removes its listener", async () => {
  const events = new EventTarget();
  let calls = 0;
  let resolve!: (devices: MediaDeviceInfo[]) => void;
  const media = Object.assign(events, {
    enumerateDevices: () => {
      calls++;
      return new Promise<MediaDeviceInfo[]>((done) => {
        resolve = done;
      });
    },
  });
  const updates: MediaDeviceInfo[][] = [];
  const stop = observePreviewDevices(media, (devices) => updates.push(devices));
  stop();
  resolve([{ deviceId: "late-mic", kind: "audioinput" } as MediaDeviceInfo]);
  await Promise.resolve();
  events.dispatchEvent(new Event("devicechange"));
  assert.equal(calls, 1);
  assert.deepEqual(updates, []);
  assert.doesNotThrow(() =>
    observePreviewDevices(undefined, () => assert.fail("no media devices"))(),
  );
});
