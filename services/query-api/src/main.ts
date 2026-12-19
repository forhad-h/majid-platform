import { createPool } from "@majid/db";
import { createRedis, PositionCache } from "@majid/positions";
import { buildQueryApi } from "./app.ts";
import { PgLatestPositionStore, RedisLatestPositionStore, type LatestPositionStore } from "./store.ts";

const port = Number(process.env.QUERY_API_PORT ?? 8090);
const corsOrigins = (process.env.QUERY_API_CORS_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// redis (default): the current-position cache from plan 03. postgres: the
// asset_latest_position view, as before the cache existed.
const storeKind = process.env.POSITION_STORE ?? "redis";
if (storeKind !== "redis" && storeKind !== "postgres") throw new Error(`POSITION_STORE must be redis or postgres, got ${storeKind}`);
const pool = storeKind === "postgres" ? createPool() : null;
const redis = storeKind === "redis" ? createRedis() : null;
const store: LatestPositionStore = pool ? new PgLatestPositionStore(pool) : new RedisLatestPositionStore(new PositionCache(redis!));

const app = buildQueryApi({
  store,
  corsOrigins,
  logger: { level: process.env.LOG_LEVEL ?? "info" },
});
await app.listen({ host: "0.0.0.0", port });

async function shutdown() {
  await app.close();
  await pool?.end();
  redis?.disconnect();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
