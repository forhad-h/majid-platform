/**
 * Plan 14 demo: one trace from an HTTP request to the database row. The gateway's
 * request span, its Kafka publish span and the writer's store span share one trace
 * id, linked parent to child through the message headers; the row is in TimescaleDB.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { createPool, migrate, type Pool } from "@majid/db";
import { createIdempotentProducer, createKafka, ensureTopics, type Consumer, type Producer } from "@majid/kafka";
import { startServiceTelemetry, type RunningTelemetry } from "@majid/telemetry";
import { buildGateway } from "../../services/ingest-gateway/src/app.ts";
import { MemoryIdempotencyStore } from "../../services/ingest-gateway/src/idempotency.ts";
import { TelemetryWriter } from "../../services/telemetry-writer/src/consumer.ts";
import { TelemetryRepository } from "../../services/telemetry-writer/src/repository.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SOURCE = `it-trace-${run}`.slice(0, 32);

const spans = new InMemorySpanExporter();
let telemetry: RunningTelemetry;
let pool: Pool;
let producer: Producer;
let writer: TelemetryWriter;
let gateway: FastifyInstance;

async function until<T>(fn: () => T | Promise<T>, ok: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let v = await fn();
  while (!ok(v) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    v = await fn();
  }
  return v;
}

beforeAll(async () => {
  telemetry = startServiceTelemetry("majid-it", { OTEL_TRACES_EXPORTER: "none" }, { spanExporter: spans });
  pool = createPool();
  await migrate(pool);
  const kafka = createKafka(`it-trace-${run}`);
  await ensureTopics(kafka);
  producer = createIdempotentProducer(kafka);
  await producer.connect();
  writer = new TelemetryWriter({
    kafka,
    repository: new TelemetryRepository(pool, 8),
    groupId: `it-trace-writer-${run}`,
    fromBeginning: false,
  });
  const joined = new Promise<void>((r) => {
    const c = (writer as unknown as { consumer: Consumer }).consumer;
    c.on(c.events.GROUP_JOIN, () => r());
  });
  await writer.start();
  await joined;
  gateway = buildGateway({ producer, idempotency: new MemoryIdempotencyStore(60_000) });
});

afterAll(async () => {
  await gateway?.close();
  await writer?.stop();
  await producer?.disconnect();
  await pool.query("DELETE FROM telemetry WHERE source = $1", [SOURCE]);
  await pool.query("DELETE FROM assets WHERE source = $1", [SOURCE]);
  await pool.end();
  await telemetry?.shutdown();
});

describe("one trace from an HTTP request to the database row", () => {
  it("links the gateway request, the Kafka publish and the stored row", async () => {
    const ts = new Date(Date.now() - 5_000).toISOString();
    const r = await gateway.inject({
      method: "POST",
      url: "/v1/telemetry",
      payload: { source: SOURCE, external_id: "van-1", asset_type: "vehicle", ts, lat: 47.37, lon: 8.54 },
    });
    expect(r.statusCode).toBe(202);

    const stored = await until(
      () => spans.getFinishedSpans().find((s) => s.name === "telemetry.store" && s.attributes["majid.asset_key"] === `${SOURCE}:van-1`),
      (s) => s !== undefined,
    );
    expect(stored).toBeDefined();
    const finished = spans.getFinishedSpans();
    const request = finished.find((s) => s.name === "POST /v1/telemetry")!;
    const publish = finished.find((s) => s.name === "telemetry.raw publish")!;
    const traceId = request.spanContext().traceId;
    expect(publish.spanContext().traceId).toBe(traceId);
    expect(publish.parentSpanContext?.spanId).toBe(request.spanContext().spanId);
    expect(stored!.spanContext().traceId).toBe(traceId);
    expect(stored!.parentSpanContext?.spanId).toBe(publish.spanContext().spanId);
    expect(stored!.attributes["majid.event_ts"]).toBe(ts);

    // The row the trace ends at.
    const row = await pool.query("SELECT ts FROM telemetry WHERE source = $1", [SOURCE]);
    expect(row.rows.map((x) => (x.ts as Date).toISOString())).toEqual([ts]);
  });
});
