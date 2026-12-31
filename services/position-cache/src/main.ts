import { flushLogs, serviceLogger } from "@majid/telemetry";
import { createPool } from "@majid/db";
import { createKafka } from "@majid/kafka";
import { createRedis, PositionCache } from "@majid/positions";
import { loadConfig } from "./config.ts";
import { PositionCacheUpdater } from "./updater.ts";
import { warmFromDatabase } from "./warm.ts";

const log = serviceLogger("position-cache");
const config = loadConfig();
const redis = createRedis();
const cache = new PositionCache(redis);
const updater = new PositionCacheUpdater({
  exitOnCrash: true,
  kafka: createKafka("position-cache"),
  cache,
  groupId: config.groupId,
  h3Resolution: config.h3Resolution,
  partitionsConsumedConcurrently: config.partitionsConsumedConcurrently,
  fromBeginning: config.fromBeginning,
});

// After a Redis restart the cache is empty; fill it from the database's latest
// positions (newer-wins, so live fixes arriving meanwhile are never overwritten).
if (config.warmFromDatabase && (await cache.size()) === 0) {
  const pool = createPool(undefined, 2);
  try {
    const t0 = Date.now();
    const warmed = await warmFromDatabase(pool, cache, config.retentionSeconds);
    log.info({ warmed, ms: Date.now() - t0 }, "warmed the empty cache from TimescaleDB");
  } catch (e) {
    log.warn(e, "could not warm the cache from TimescaleDB; it fills from live telemetry");
  } finally {
    await pool.end();
  }
}

await updater.start();
log.info({ ...config }, "keeping the Redis position cache from telemetry.raw");

const pruneTimer = setInterval(() => {
  updater.prune(config.retentionSeconds).catch((e) => log.error(e, "prune failed"));
}, config.pruneEveryMs);
const statsTimer = setInterval(async () => {
  const assets = await cache.size().catch(() => null);
  log.info({ ...updater.stats, assets }, "progress");
}, 15_000);

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  clearInterval(pruneTimer);
  clearInterval(statsTimer);
  await updater.stop().catch((e) => log.error(e));
  redis.disconnect();
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
