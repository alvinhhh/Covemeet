import assert from "node:assert/strict";
import { createServer as createListener } from "node:net";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";

test("development startup refuses an occupied port without moving the browser origin", async (t) => {
  const listener = createListener();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  const port = listener.address().port;
  const server = await createServer({
    root: fileURLToPath(new URL("../apps/web/", import.meta.url)),
    configFile: fileURLToPath(new URL("../apps/web/vite.config.ts", import.meta.url)),
    logLevel: "silent",
    server: { host: "127.0.0.1", port, watch: null, hmr: false },
  });
  t.after(() => server.close());
  await assert.rejects(server.listen(), new RegExp("Port " + port + " is already in use"));
  assert.equal(listener.listening, true);
});
