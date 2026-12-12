import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(
  new URL("./shutdown.fixture.mjs", import.meta.url),
);

async function start(t, mode) {
  const child = spawn(process.execPath, ["--import", "tsx", fixture, mode], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const messages = [];
  const waiters = new Set();
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.on("message", (message) => {
    messages.push(message);
    for (const waiter of waiters) waiter();
  });
  // close follows exit only after stderr and IPC streams have closed.
  const exited = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  });
  const wait = async (event, predicate = () => true) => {
    const found = () => messages.find((m) => m.event === event && predicate(m));
    if (found()) return found();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`Missing ${event}; stderr: ${stderr}`));
      }, 3000);
      const check = () => {
        const message = found();
        if (!message) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(message);
      };
      waiters.add(check);
    });
  };
  const { port } = await wait("ready");
  return { child, port, wait, messages, exited, stderr: () => stderr };
}

async function download(t, port) {
  const request = http.get({
    host: "127.0.0.1",
    port,
    path: "/download",
    agent: false,
  });
  t.after(() => request.destroy());
  const [response] = await once(request, "response");
  response.on("error", () => {});
  t.after(() => response.destroy());
  const [chunk] = await once(response, "data");
  assert.equal(chunk.toString(), "synthetic download\n");
  return response;
}

test(
  "repeated SIGTERM/SIGINT wait for one graceful close",
  { timeout: 6000 },
  async (t) => {
    const p = await start(t, "draining");
    p.child.kill("SIGTERM");
    await p.wait("cleanupStarted");
    p.child.kill("SIGINT");
    await p.wait("signal", (m) => m.signal === "SIGINT");
    p.child.kill("SIGTERM");
    await p.wait(
      "signal",
      (m) =>
        m.signal === "SIGTERM" &&
        p.messages.filter(
          (message) =>
            message.event === "signal" && message.signal === "SIGTERM",
        ).length === 2,
    );
    p.child.send({ event: "finishCleanup" });
    assert.deepEqual(await p.exited, [0, null]);
    assert.equal(p.messages.filter((m) => m.event === "closeCalled").length, 1);
    assert(p.messages.some((m) => m.event === "cleanupFinished"));
    assert.equal(p.stderr(), "");
  },
);

test(
  "disconnecting mid-download releases server close",
  { timeout: 6000 },
  async (t) => {
    const p = await start(t, "download");
    const response = await download(t, p.port);
    p.child.kill("SIGINT");
    await p.wait("closeCalled");
    response.destroy();
    assert.deepEqual(await p.exited, [0, null]);
    assert(p.messages.some((m) => m.event === "cleanupFinished"));
    assert.equal(p.stderr(), "");
  },
);

test(
  "stalled download and close hook exit before the 45-second container stop",
  // Fixture startup is separate from the measured signal-to-exit deadline.
  { timeout: 55_000 },
  async (t) => {
    // Exercise the actual production deadline in both HTTP drain and cleanup.
    const downloadProcess = await start(t, "download");
    const hookProcess = await start(t, "hook-stalled");
    await download(t, downloadProcess.port);
    const started = performance.now();
    for (const p of [downloadProcess, hookProcess]) p.child.kill("SIGTERM");
    await Promise.all([
      downloadProcess.wait("closeCalled"),
      hookProcess.wait("cleanupStarted"),
    ]);
    for (const p of [downloadProcess, hookProcess]) {
      p.child.kill("SIGINT");
      await p.wait("signal", (m) => m.signal === "SIGINT");
      p.child.kill("SIGTERM");
    }
    for (const p of [downloadProcess, hookProcess]) {
      assert.deepEqual(await p.exited, [1, null]);
      assert.equal(
        p.messages.filter((m) => m.event === "closeCalled").length,
        1,
      );
      assert.match(p.stderr(), /Meeting API shutdown deadline exceeded/);
      assert(!p.messages.some((m) => m.event === "cleanupFinished"));
    }
    const elapsed = performance.now() - started;
    assert(elapsed >= 39_500 && elapsed < 44_000, `shutdown took ${elapsed}ms`);
    assert(!downloadProcess.messages.some((m) => m.event === "cleanupStarted"));
  },
);

for (const mode of ["throws", "rejects"])
  test(
    `${mode} during close exits with failure`,
    { timeout: 6000 },
    async (t) => {
      const p = await start(t, mode);
      p.child.kill("SIGTERM");
      assert.deepEqual(await p.exited, [1, null]);
      assert.match(
        p.stderr(),
        /Meeting API shutdown failed.*synthetic close failure/s,
      );
    },
  );
