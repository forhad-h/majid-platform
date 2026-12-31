import { flushLogs, serviceLogger } from "@majid/telemetry";
import { clickHouseFromEnv, migrateClickHouse } from "@majid/analytics";
import { DEFAULT_H3_RESOLUTION } from "@majid/contracts";
import { createKafka } from "@majid/kafka";
import { AnalyticsSink } from "./sink.ts";

const log = serviceLogger("analytics-sink");
const clickhouse = clickHouseFromEnv();
await migrateClickHouse(clickhouse);
const config = {
  groupId: process.env.ANALYTICS_SINK_GROUP_ID ?? "analytics-sink",
  fromBeginning: (process.env.ANALYTICS_SINK_FROM_BEGINNING ?? "true") === "true",
  h3Resolution: Number(process.env.H3_RESOLUTION ?? DEFAULT_H3_RESOLUTION),
};
const sink = new AnalyticsSink({ kafka: createKafka("analytics-sink"), clickhouse, ...config, exitOnCrash: true });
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
