import { flushLogs, serviceLogger } from "@majid/telemetry";
import { createPool } from "@majid/db";
import { PgGeofenceStore } from "@majid/geofences";
import { createKafka } from "@majid/kafka";
import { loadConfig } from "./config.ts";
import { AlertEngine } from "./engine.ts";
import { PgAssetStateStore } from "./state-store.ts";

const log = serviceLogger("alert-engine");
const config = loadConfig();
const pool = createPool(undefined, 4);
const engine = new AlertEngine({
  exitOnCrash: true,
  kafka: createKafka("alert-engine"),
  store: new PgGeofenceStore(pool),
  groupId: config.groupId,
  reloadMs: config.reloadMs,
  suddenStop: config.suddenStop,
  stateStore: config.keepState ? new PgAssetStateStore(pool) : undefined,
  log,
  onAlerts: (alerts) => {
    for (const a of alerts) log.info({ kind: a.kind, asset: a.asset_key, geofence: a.geofence_name }, a.message);
  },
});
await engine.start();
log.info({ ...config }, "evaluating telemetry.raw against geofences");

const timer = setInterval(() => log.info(engine.stats, "progress"), 15_000);
async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  clearInterval(timer);
  await engine.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
