import Fastify from "fastify";
import { PassThrough } from "node:stream";
import { installShutdown } from "../../apps/api/src/shutdown.ts";

const mode = process.argv[2];
const report = (event, extra = {}) =>
  new Promise((resolve, reject) => {
    process.send({ event, ...extra }, (error) =>
      error ? reject(error) : resolve(),
    );
  });
const drain =
  mode === "draining"
    ? new Promise((resolve) => {
        const release = (message) => {
          if (message?.event !== "finishCleanup") return;
          process.off("message", release);
          resolve();
        };
        process.on("message", release);
      })
    : undefined;
const app = Fastify({ logger: false });
app.get("/download", (_, reply) => {
  const source = new PassThrough();
  source.write("synthetic download\n");
  return reply.send(source);
});
app.addHook("onClose", async () => {
  await report("cleanupStarted");
  if (drain) await drain;
  if (mode === "hook-stalled") await new Promise(() => {});
  await report("cleanupFinished");
});
await app.listen({ host: "127.0.0.1", port: 0 });
installShutdown({
  close() {
    report("closeCalled");
    if (mode === "throws") throw new Error("synthetic close failure");
    if (mode === "rejects")
      return Promise.reject(new Error("synthetic close failure"));
    return app.close();
  },
});
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => report("signal", { signal }));
await report("ready", { port: app.server.address().port });
