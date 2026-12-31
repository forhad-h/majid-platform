import { flushLogs, serviceLogger, startServiceTelemetry } from "@majid/telemetry";
import { createPool } from "@majid/db";
import { createKafka, telemetryTopics } from "@majid/kafka";
import { loadConfig } from "./config.ts";
import { TelemetryWriter } from "./consumer.ts";
import { TelemetryRepository } from "./repository.ts";

// First: spans and metrics (OTLP to the Collector when OTEL_EXPORTER_OTLP_ENDPOINT is set).
const telemetry = startServiceTelemetry("majid-telemetry-writer");

const log = serviceLogger("telemetry-writer");
const config = loadConfig();
const pool = createPool();
const writer = new TelemetryWriter({
  log,
  exitOnCrash: true,
  kafka: createKafka("telemetry-writer"),
  repository: new TelemetryRepository(pool, config.h3Resolution),
  groupId: config.groupId,
  partitionsConsumedConcurrently: config.partitionsConsumedConcurrently,
  fromBeginning: config.fromBeginning,
});

await writer.start();
log.info({ ...config, topics: telemetryTopics() }, "consuming telemetry");

const timer = setInterval(() => log.info(writer.stats, "progress"), 15_000);

async function shutdown(signal: string) {
  log.info({ signal }, "shutting down");
  clearInterval(timer);
  await writer.stop().catch((e) => log.error(e));
  await pool.end().catch((e) => log.error(e));
  await telemetry.shutdown().catch(() => {});
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
