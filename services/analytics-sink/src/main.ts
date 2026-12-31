import { flushLogs, serviceLogger } from "@majid/telemetry";
import { clickHouseFromEnv, migrateClickHouse } from "@majid/analytics";
import { DEFAULT_H3_RESOLUTION } from "@majid/contracts";
import { createKafka } from "@majid/kafka";
import { AnalyticsSink } from "./sink.ts";

const log = serviceLogger("analytics-sink");
// A request to a replica that vanished hangs until this timeout; then the batch
// is retried, usually on the other replica.
const clickhouse = clickHouseFromEnv({ ...process.env, CLICKHOUSE_TIMEOUT_MS: process.env.CLICKHOUSE_TIMEOUT_MS ?? "10000" });
await migrateClickHouse(clickhouse);
const config = {
  groupId: process.env.ANALYTICS_SINK_GROUP_ID ?? "analytics-sink",
  fromBeginning: (process.env.ANALYTICS_SINK_FROM_BEGINNING ?? "true") === "true",
  h3Resolution: Number(process.env.H3_RESOLUTION ?? DEFAULT_H3_RESOLUTION),
};
const sink = new AnalyticsSink({ kafka: createKafka("analytics-sink"), clickhouse, ...config, exitOnCrash: true, log });
await sink.start();
log.info(config, "copying telemetry.raw into ClickHouse");

const timer = setInterval(() => log.info(sink.stats, "progress"), 15_000);
async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  clearInterval(timer);
  await sink.stop().catch(() => undefined);
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
