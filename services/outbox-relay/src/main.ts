import { flushLogs, serviceLogger, startServiceTelemetry } from "@majid/telemetry";
import { createPool, PgOutboxStore } from "@majid/db";
import { createKafka, ensureTopics } from "@majid/kafka";
import { OutboxRelay } from "bayt-al-hikma/outbox";
import { lazyCounter } from "@majid/telemetry";
import { KafkaOutboxSink } from "./sink.ts";

// First: spans and metrics (OTLP to the Collector when OTEL_EXPORTER_OTLP_ENDPOINT is set).
const telemetry = startServiceTelemetry("majid-outbox-relay");

const log = serviceLogger("outbox-relay");
const env = process.env;
const batchSize = Number(env.OUTBOX_BATCH ?? 500);
const idleMs = Number(env.OUTBOX_IDLE_MS ?? 200);
// Crash injection for the plan 13 demo: exit hard after the Nth batch commits
// (before the database mark), or inside the Nth transaction (before it commits).
const crashAfterCommit = Number(env.OUTBOX_CRASH_AFTER_COMMIT ?? 0);
const crashBeforeCommit = Number(env.OUTBOX_CRASH_BEFORE_COMMIT ?? 0);

const pool = createPool();
const kafka = createKafka("outbox-relay");
await ensureTopics(kafka);

// One relay at a time: a second copy waits here as a standby.
const lockClient = await pool.connect();
await lockClient.query("SELECT pg_advisory_lock(hashtext('majid_outbox_relay'))");

const published = lazyCounter("@majid/outbox-relay", "majid.outbox.published", { description: "Outbox rows published to Kafka" });
let committed = 0;
let attempted = 0;
const sink = new KafkaOutboxSink(kafka, {
  transactionalId: env.OUTBOX_TRANSACTIONAL_ID ?? "majid-outbox-relay",
  beforeCommit: () => {
    attempted += 1;
    if (crashBeforeCommit && attempted === crashBeforeCommit) {
      log.warn({ batch: attempted }, "crash injected before commit");
      process.exit(86);
    }
  },
});
await sink.connect();
const relay = new OutboxRelay(new PgOutboxStore(pool), sink, {
  batchSize,
  hooks: {
    afterPublish: (records) => {
      published.add(records.length);
      committed += 1;
      if (crashAfterCommit && committed === crashAfterCommit) {
        log.warn({ batch: committed }, "crash injected after commit, before the database mark");
        process.exit(87);
      }
    },
  },
});

const ac = new AbortController();
const recovered = await relay.recover();
log.info({ recovered, batchSize }, "relaying outbox to Kafka");
const running = (async () => {
  while (!ac.signal.aborted) {
    if ((await relay.runOnce()) === 0) await new Promise((r) => setTimeout(r, idleMs));
  }
})().catch((e) => {
  log.error(e, "relay failed");
  process.exit(1);
});
const timer = setInterval(() => log.info(relay.stats, "progress"), 15_000);

async function shutdown(signal: string) {
  log.info({ signal, ...relay.stats }, "shutting down");
  clearInterval(timer);
  ac.abort();
  await running;
  await sink.disconnect().catch((e) => log.error(e));
  lockClient.release();
  await pool.end().catch((e) => log.error(e));
  await telemetry.shutdown().catch(() => {});
  await flushLogs();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
