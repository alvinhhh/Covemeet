import { loadConfig } from "./config.js";
import { PgStore } from "./store.js";
import { LiveMedia } from "./media.js";
import { createApp } from "./server.js";
import { installShutdown } from "./shutdown.js";
const config = loadConfig();
const store = new PgStore(config.databaseUrl, {
  tls: config.production,
  ca: config.databaseCa,
});
await store.init();
const app = await createApp(config, store, new LiveMedia(config, store));
await app.listen({ host: config.host, port: config.port });
console.log(`Meeting API listening on ${config.host}:${config.port}`);
installShutdown(app);
