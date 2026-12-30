import { createPool } from "@majid/db";
import { PgDeviceRegistry } from "@majid/devices";
import { PgEdgeSync } from "@majid/edge-sync";
import { PgGeofenceStore } from "@majid/geofences";
import { createKafka, ensureTopics, regionFromEnv, remoteStateChangeTopics, remoteVehicleStateTopics } from "@majid/kafka";
import { flushLogs, serviceLogger } from "@majid/telemetry";
import { StateMirror } from "./mirror.ts";

const log = serviceLogger("state-mirror");
const region = regionFromEnv();
const topics = [...remoteVehicleStateTopics(), ...remoteStateChangeTopics()];
const pool = createPool();
const kafka = createKafka("state-mirror");
await ensureTopics(kafka);
// Applied here without publishing again: only what this region's own clients change goes out.
const mirror = new StateMirror({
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

const timer = setInterval(() => log.info(mirror.stats, "progress"), 15_000);
async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  clearInterval(timer);
  await mirror.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
