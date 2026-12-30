import { regionFromEnv } from "@majid/kafka";
import { createPool } from "@majid/db";
import { flushLogs, serviceLogger, startServiceTelemetry } from "@majid/telemetry";
import { PgEdgeSync } from "@majid/edge-sync";
import { DEFAULT_H3_RESOLUTION } from "@majid/contracts";
import { createRedis, PositionCache } from "@majid/positions";
import { PgGeofenceStore } from "@majid/geofences";
import { clickHouseFromEnv, dailySummary, hourlyActivity } from "@majid/analytics";
import { buildQueryApi } from "./app.ts";
import { apiAuthFromEnv } from "./auth.ts";
import { PgHistoryStore } from "./history.ts";
import { PgLatestPositionStore, RedisLatestPositionStore, type LatestPositionStore } from "./store.ts";

// First: spans and metrics (OTLP to the Collector when OTEL_EXPORTER_OTLP_ENDPOINT is set).
const regionSettings = regionFromEnv();
const multiRegion = regionSettings && regionSettings.regions.length > 1 ? regionSettings.region : undefined;
const telemetry = startServiceTelemetry("majid-query-api");

const port = Number(process.env.QUERY_API_PORT ?? 8090);
const corsOrigins = (process.env.QUERY_API_CORS_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// redis (default): the current-position cache from plan 03. postgres: the
// asset_latest_position view, as before the cache existed.
const storeKind = process.env.POSITION_STORE ?? "redis";
if (storeKind !== "redis" && storeKind !== "postgres") throw new Error(`POSITION_STORE must be redis or postgres, got ${storeKind}`);
// History (tracks and area queries over a time range) always reads TimescaleDB.
const pool = createPool(undefined, Number(process.env.QUERY_API_PG_POOL ?? 10));
const redis = storeKind === "redis" ? createRedis() : null;
// The key prefix lets a benchmark run against its own cache beside the dev one.
const store: LatestPositionStore = redis
  ? new RedisLatestPositionStore(new PositionCache(redis, process.env.POSITION_KEY_PREFIX || undefined))
  : new PgLatestPositionStore(pool);
const storedH3Resolution = Number(process.env.H3_RESOLUTION ?? DEFAULT_H3_RESOLUTION);

const app = buildQueryApi({
  store,
  history: new PgHistoryStore(pool),
  geofences: new PgGeofenceStore(pool),
  // With several regions, vehicle state changes also go out for the others to merge.
  assetState: new PgEdgeSync(pool, { region: multiRegion }),
  // ClickHouse (CLICKHOUSE_URL, default :8123); when it is down only the analytics endpoints answer 503.
  analytics: (() => {
    const ch = clickHouseFromEnv();
    return { daily: (days: number, source?: string) => dailySummary(ch, days, source), hourly: (days: number, source: string) => hourlyActivity(ch, days, source) };
  })(),
  storedH3Resolution,
  corsOrigins,
  // Sign-in: QUERY_API_AUTH and OIDC_ISSUER (see auth.ts); off without a provider.
  auth: apiAuthFromEnv(),
  logger: serviceLogger("query-api"),
});
await app.listen({ host: "0.0.0.0", port });

async function shutdown() {
  await app.close();
  await pool.end();
  redis?.disconnect();
  await telemetry.shutdown().catch(() => {});
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
