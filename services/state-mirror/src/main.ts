import { createPool } from "@majid/db";
import { PgDeviceRegistry } from "@majid/devices";
import { PgEdgeSync } from "@majid/edge-sync";
import { PgGeofenceStore } from "@majid/geofences";
import {
  createKafka,
  ensureTopics,
  regionFromEnv,
  remoteStateChangeTopics,
  remoteVehicleStateTopics,
  schemaRegistryFromEnv,
  schemaRegistriesFromEnv,
} from "@majid/kafka";
import { flushLogs, serviceLogger } from "@majid/telemetry";
import { StateMirror } from "./mirror.ts";
import { SchemaCopier } from "./schemas.ts";

const log = serviceLogger("state-mirror");
const region = regionFromEnv();
const topics = [...remoteVehicleStateTopics(), ...remoteStateChangeTopics()];
const pool = createPool();
const kafka = createKafka("state-mirror");
await ensureTopics(kafka);
// Applied here without publishing again: only what this region's own clients change goes out.
const mirror = new StateMirror({
  exitOnCrash: true,
  kafka,
  region: region?.region ?? "",
  sync: new PgEdgeSync(pool),
  geofences: new PgGeofenceStore(pool),
  devices: new PgDeviceRegistry(pool),
  topics,
  groupId: process.env.STATE_MIRROR_GROUP_ID ?? "majid-state-mirror",
  log,
});
await mirror.start();
log.info({ region: region?.region, topics }, "applying the other regions' vehicle state, geofences and devices");

// With several regions, this region's schema registry also holds every other
// region's schemas, ids included (ADR 0016).
const others = (schemaRegistriesFromEnv() ?? []).filter((r) => !r.local).map((r) => ({ region: r.region, client: r.client }));
const copier =
  others.length > 0 ? new SchemaCopier(others, schemaRegistryFromEnv(), log, Number(process.env.SCHEMA_COPY_INTERVAL_MS ?? 10_000)) : undefined;
if (copier) {
  await copier.start();
  log.info({ from: others.map((o) => o.region) }, "copying the other regions' schema registries");
}

const timer = setInterval(() => log.info({ ...mirror.stats, schemas: copier?.stats }, "progress"), 15_000);
async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  clearInterval(timer);
  await copier?.stop().catch(() => undefined);
  await mirror.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
