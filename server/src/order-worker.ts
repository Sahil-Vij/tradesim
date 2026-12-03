import { Redis } from "ioredis";
import { loadDatabaseUrl, loadRedisUrl } from "./config.ts";
import { createPool } from "./db/pool.ts";
import { publishFills } from "./live/events.ts";
import { startMatcher } from "./orders/matcher.ts";

// Fills open limit orders as prices move. Run as many as needed; they share one queue.
const url = loadRedisUrl();
const pool = createPool(loadDatabaseUrl());
const redis = new Redis(url);
const worker = startMatcher({
  url,
  pool,
  // Open pages hear about fills over the WebSocket gateway instead of polling for them.
  onFilled: (orders) => publishFills(redis, pool, orders.map((o) => o.id)),
});
worker.on("failed", (job, err) => {
  console.error(`matching ${job?.id} failed (attempt ${job?.attemptsMade}):`, err);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    worker.close().then(() => Promise.all([pool.end(), redis.quit()])).then(() => process.exit(0));
  });
}
