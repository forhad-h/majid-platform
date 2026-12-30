/**
 * Plan 14 live check against the shared telemetry stack (`make up obs-up`):
 * runs the gateway and the writer in this process with OTLP export on, posts one
 * fix, and checks in OpenObserve that
 *   1. one trace holds the gateway request, the Kafka publish and the writer's store span,
 *   2. the gateway's and writer's metrics arrived,
 *   3. TimescaleDB's container logs arrived through the Collector,
 *   4. the gateway's own log lines arrived as OTLP logs (serviceLogger), with
 *      severity, which the app-log alerts read.
 * Exits non-zero with the reason if any of them never shows up.
 */
import { createIdempotentProducer, createKafka, ensureTopics, type Consumer } from "@majid/kafka";
import { createPool, migrate } from "@majid/db";
import { flushLogs, serviceLogger, startServiceTelemetry } from "@majid/telemetry";
import { buildGateway } from "../services/ingest-gateway/src/app.ts";
import { MemoryIdempotencyStore } from "../services/ingest-gateway/src/idempotency.ts";
import { TelemetryWriter } from "../services/telemetry-writer/src/consumer.ts";
import { TelemetryRepository } from "../services/telemetry-writer/src/repository.ts";

const O2 = process.env.OPENOBSERVE_URL ?? "http://localhost:5080";
const AUTH =
  "Basic " +
  Buffer.from(`${process.env.OPENOBSERVE_USER ?? "admin@majid.local"}:${process.env.OPENOBSERVE_PASSWORD ?? "Majid-dev-2026!"}`).toString(
    "base64",
  );
const OTLP = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318";
const TIMEOUT_MS = Number(process.env.OBS_SMOKE_TIMEOUT_MS ?? 180_000);
const run = Date.now().toString(36);
const SOURCE = `obs-smoke-${run}`;

const ok = (what: string) => console.log(`observability smoke: ok: ${what}`);
function fail(what: string): never {
  console.error(`observability smoke: FAIL: ${what}`);
  process.exit(1);
}

async function search(type: "traces" | "logs" | "metrics", sql: string): Promise<Record<string, unknown>[]> {
  const end = Date.now() * 1000 + 60_000_000;
  const res = await fetch(`${O2}/api/default/_search?type=${type}`, {
    method: "POST",
    headers: { authorization: AUTH, "content-type": "application/json" },
    body: JSON.stringify({ query: { sql, start_time: end - 3_600_000_000, end_time: end, from: 0, size: 100 } }),
  }).catch(() => null);
  if (!res?.ok) return [];
  return ((await res.json()) as { hits?: Record<string, unknown>[] }).hits ?? [];
}

async function waitFor<T>(what: string, probe: () => Promise<T | null>, deadline: number): Promise<T> {
  for (;;) {
    const v = await probe().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) fail(`${what} never reached OpenObserve`);
    await new Promise((r) => setTimeout(r, 3_000));
  }
}

const deadline = Date.now() + TIMEOUT_MS;
await waitFor("the Collector", async () => ((await fetch("http://localhost:13133").catch(() => null))?.ok ? true : null), deadline);
ok("Collector healthy");

const telemetry = startServiceTelemetry("majid-obs-smoke", {
  ...process.env,
  OTEL_EXPORTER_OTLP_ENDPOINT: OTLP,
  OTEL_TRACES_EXPORTER: "otlp",
  OTEL_METRIC_EXPORT_INTERVAL: "2000",
});
const pool = createPool();
await migrate(pool);
const kafka = createKafka(`obs-smoke-${run}`);
await ensureTopics(kafka);
const producer = createIdempotentProducer(kafka);
await producer.connect();
const writer = new TelemetryWriter({
  kafka,
  repository: new TelemetryRepository(pool, 8),
  groupId: `obs-smoke-${run}`,
  fromBeginning: false,
});
const joined = new Promise<void>((r) => {
  const c = (writer as unknown as { consumer: Consumer }).consumer;
  c.on(c.events.GROUP_JOIN, () => r());
});
await writer.start();
await joined;
const log = serviceLogger("obs-smoke", { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: OTLP, OTEL_TRACES_EXPORTER: "otlp" });
const gateway = buildGateway({ producer, idempotency: new MemoryIdempotencyStore(60_000), logger: log });

try {
  const r = await gateway.inject({
    method: "POST",
    url: "/v1/telemetry",
    payload: { source: SOURCE, external_id: "van-1", asset_type: "vehicle", ts: new Date().toISOString(), lat: 47.37, lon: 8.54 },
  });
  if (r.statusCode !== 202) fail(`gateway answered ${r.statusCode}`);
  await waitFor(
    "the stored row",
    async () => ((await pool.query("SELECT 1 FROM telemetry WHERE source = $1", [SOURCE])).rowCount ? true : null),
    deadline,
  );
  ok("fix stored in TimescaleDB");
  await new Promise((r) => setTimeout(r, 2_500)); // one metric export
  await telemetry.forceFlush();

  const store = await waitFor(
    "the writer's store span",
    async () =>
      (
        await search(
          "traces",
          `SELECT trace_id FROM "default" WHERE operation_name = 'telemetry.store' AND majid_asset_key = '${SOURCE}:van-1'`,
        )
      )[0] ?? null,
    deadline,
  );
  const traceId = String(store.trace_id);
  const names = await waitFor(
    "the whole trace",
    async () => {
      const hits = await search("traces", `SELECT operation_name FROM "default" WHERE trace_id = '${traceId}'`);
      const ops = new Set(hits.map((h) => String(h.operation_name)));
      return ["POST /v1/telemetry", "telemetry.raw publish", "telemetry.store"].every((n) => ops.has(n)) ? [...ops] : null;
    },
    deadline,
  );
  ok(`one trace ${traceId}: ${names.sort().join(", ")}`);

  await waitFor(
    "gateway metrics",
    async () => ((await search("metrics", `SELECT * FROM "majid_gateway_events"`)).length ? true : null),
    deadline,
  );
  ok("gateway metrics (majid_gateway_events)");
  await waitFor(
    "writer metrics",
    async () => ((await search("metrics", `SELECT * FROM "majid_writer_events"`)).length ? true : null),
    deadline,
  );
  ok("writer metrics (majid_writer_events)");
  await waitFor(
    "TimescaleDB logs",
    async () =>
      (await search("logs", `SELECT service_name FROM "default" WHERE service_name = 'majid-timescaledb'`)).length ? true : null,
    deadline,
  );
  ok("TimescaleDB container logs");
  log.info({ source: SOURCE }, "observability smoke: a log line from the service");
  await flushLogs();
  const lines = await waitFor(
    "the service's own log lines",
    async () => {
      const hits = await search("logs", `SELECT severity, body, trace_id FROM "default" WHERE service_name = 'majid-obs-smoke'`);
      return hits.some((h) => h.severity === "INFO") ? hits : null;
    },
    deadline,
  );
  const traced = lines.filter((h) => h.trace_id === traceId).length;
  ok(`service log lines as OTLP logs (${lines.length}, ${traced} on the fix's trace)`);
} finally {
  await gateway.close();
  await writer.stop();
  await producer.disconnect();
  await pool.query("DELETE FROM telemetry WHERE source = $1", [SOURCE]);
  await pool.query("DELETE FROM assets WHERE source = $1", [SOURCE]);
  await pool.end();
  await telemetry.shutdown();
}
