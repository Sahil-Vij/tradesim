import { Redis } from "ioredis";
import { createApp } from "./app.ts";
import { loadConfig, loadDatabaseUrl, loadRedisUrl } from "./config.ts";
import { createPool } from "./db/pool.ts";
import { attachLiveGateway } from "./live/gateway.ts";

const config = loadConfig();
const redisUrl = loadRedisUrl();
const pool = createPool(loadDatabaseUrl());
const redis = new Redis(redisUrl);
const app = createApp({ pool, redis, jwtSecret: config.jwtSecret, secureCookies: config.secureCookies });
const server = app.listen(config.port, () => {
  console.log(`tradesim server listening on http://localhost:${config.port}`);
});
const live = attachLiveGateway({ server, redisUrl, jwtSecret: config.jwtSecret });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // Open sockets would keep server.close() waiting forever, so they go first.
    live.close().then(() => server.close(() => Promise.all([pool.end(), redis.quit()]).then(() => process.exit(0))));
  });
}
