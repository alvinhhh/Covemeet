import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { trackSignaling } from "./signaling.mjs";

test(
  "a rejected reconnect does not count as a surviving signaling session",
  { timeout: 5000 },
  async (t) => {
    const server = createServer();
    const wss = new WebSocketServer({ noServer: true });
    const tracked = trackSignaling();
    t.after(() => {
      tracked.terminate();
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      server.close();
    });
    server.on("upgrade", (req, socket, head) => {
      if (req.url === "/reconnect") {
        socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => tracked.watch(ws));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "ws://127.0.0.1:" + server.address().port;
    const client = new WebSocket(url);
    tracked.watch(client);
    await once(client, "open");
    assert.equal(tracked.counts().open, 2);
    const closed = Promise.all(
      [client, ...wss.clients].map((ws) => once(ws, "close")),
    );
    client.close(4003, "Meeting ended");
    assert.equal(tracked.idle(), false);
    await closed;
    const reconnect = new WebSocket(url + "/reconnect");
    tracked.watch(reconnect);
    assert.equal(tracked.counts().connecting, 1);
    assert.equal(tracked.idle(), false);
    const denied = new Promise((resolve) => reconnect.once("close", resolve));
    const error = await once(reconnect, "error");
    assert.match(error[0].message, /403/);
    await denied;
    assert.equal(tracked.idle(), true);
    assert.deepEqual(tracked.counts(), {
      open: 0,
      closing: 0,
      connecting: 0,
      rejected: 1,
    });
  },
);
