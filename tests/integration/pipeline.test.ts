/**
 * End to end against the dev stack (`make up`): gateway and OpenSky adapter produce
 * to Redpanda, the writer consumes into TimescaleDB. Needs KAFKA_BROKERS and
 * DATABASE_URL (defaults match the compose file).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { encodeTelemetryMessage, telemetryEncoder, Topics, type TelemetryEvent } from "@majid/contracts";
import { createPool, migrate, type Pool } from "@majid/db";
import { latLngToCellBigInt } from "bayt-al-hikma/h3";
import {
  createIdempotentProducer,
  createKafka,
  ensureTopics,
  registerTelemetrySchema,
  schemaRegistryFromEnv,
  type Consumer,
  type Producer,
} from "@majid/kafka";
import { buildGateway } from "../../services/ingest-gateway/src/app.ts";
import { MemoryIdempotencyStore } from "../../services/ingest-gateway/src/idempotency.ts";
import { buildQueryApi } from "../../services/query-api/src/app.ts";
import { PgLatestPositionStore } from "../../services/query-api/src/store.ts";
import { readFileSync } from "node:fs";
import { parseStatesResponse, ReplaySource } from "bayt-al-hikma/opensky";
import { OpenSkyPoller } from "../../services/opensky-adapter/src/poller.ts";
import { TelemetryWriter } from "../../services/telemetry-writer/src/consumer.ts";
import { TelemetryRepository } from "../../services/telemetry-writer/src/repository.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SRC = `it-${run}`;
const H3_RES = 8;
const FIXTURE = fileURLToPath(new URL("../../services/opensky-adapter/fixtures/states-sample.json", import.meta.url));

let pool: Pool;
let producer: Producer;
let writer: TelemetryWriter;
let dlq: Consumer;
const dlqSeen: { key: string | null; error: string | undefined }[] = [];

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  do {
    last = await fn();
    if (ok(last)) return last;
    await new Promise((r) => setTimeout(r, 250));
  } while (Date.now() < deadline);
  return last;
}

const count = async (sql: string, params: unknown[] = []) =>
  Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);

beforeAll(async () => {
  pool = createPool();
  await migrate(pool);
  const kafka = createKafka(`it-${run}`);
  await ensureTopics(kafka);
  producer = createIdempotentProducer(kafka);
  await producer.connect();

  writer = new TelemetryWriter({
    kafka,
    repository: new TelemetryRepository(pool, H3_RES),
    groupId: `it-writer-${run}`,
    fromBeginning: false,
  });
  dlq = kafka.consumer({ groupId: `it-dlq-${run}` });
  await dlq.connect();
  await dlq.subscribe({ topic: Topics.TelemetryDlq, fromBeginning: false });

  // Wait until both consumers own their partitions, so nothing produced below is missed.
  const joined = (c: Consumer) =>
    new Promise<void>((resolve) => c.on(c.events.GROUP_JOIN, () => resolve()));
  const dlqJoined = joined(dlq);
  await dlq.run({
    eachMessage: async ({ message }) => {
      dlqSeen.push({ key: message.key?.toString() ?? null, error: message.headers?.["x-error"]?.toString() });
    },
  });
  const writerJoined = new Promise<void>((resolve) => {
    const c = (writer as unknown as { consumer: Consumer }).consumer;
    c.on(c.events.GROUP_JOIN, () => resolve());
  });
  await writer.start();
  await Promise.all([writerJoined, dlqJoined]);
});

afterAll(async () => {
  await writer?.stop();
  await dlq?.disconnect();
  await producer?.disconnect();
  if (pool) {
    await pool.query("DELETE FROM assets WHERE source LIKE $1", [`${SRC}%`]);
    await pool.end();
  }
});

// Fixes from an hour ago, whole minutes: raw telemetry is kept 7 days (plan 08),
// so a fixed date would be dropped by the retention job once it is a week old.
const T0 = Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000;
const at = (ms: number) => new Date(T0 + ms).toISOString();

describe("ingestion pipeline", () => {
  it("gateway -> Kafka -> writer stores assets and telemetry with H3 cells", async () => {
    const gateway = buildGateway({ producer, idempotency: new MemoryIdempotencyStore(60_000) });
    const base = { source: SRC, asset_type: "vehicle" as const };
    const payload = {
      events: [
        { ...base, external_id: "truck-1", callsign: "T1", ts: at(0), lat: 23.8103, lon: 90.4125, speed_mps: 10 },
        { ...base, external_id: "truck-1", callsign: "T1", ts: at(10_000), lat: 23.8110, lon: 90.4130, speed_mps: 11 },
        { ...base, external_id: "truck-2", ts: at(0), lat: 22.3569, lon: 91.7832, battery_pct: 88 },
      ],
    };
    const res = await gateway.inject({
      method: "POST",
      url: "/v1/telemetry",
      payload,
      headers: { "idempotency-key": `${run}-batch-1` },
    });
    expect(res.statusCode).toBe(202);

    // The client retries the same request: no second publish, no extra rows.
    const retry = await gateway.inject({
      method: "POST",
      url: "/v1/telemetry",
      payload,
      headers: { "idempotency-key": `${run}-batch-1` },
    });
    expect(retry.headers["idempotent-replayed"]).toBe("true");

    const n = await until(
      () => count("SELECT count(*) AS n FROM telemetry WHERE source = $1", [SRC]),
      (v) => v >= 3,
    );
    expect(n).toBe(3);
    expect(await count("SELECT count(*) AS n FROM assets WHERE source = $1", [SRC])).toBe(2);

    const row = (
      await pool.query<{ h3_cell: string; lat: number; lon: number; asset_type: string; callsign: string }>(
        `SELECT t.h3_cell, ST_Y(t.geom) AS lat, ST_X(t.geom) AS lon, a.asset_type, a.callsign
         FROM telemetry t JOIN assets a ON a.id = t.asset_id
         WHERE a.source = $1 AND a.external_id = 'truck-1' ORDER BY t.ts LIMIT 1`,
        [SRC],
      )
    ).rows[0]!;
    expect(row).toMatchObject({ lat: 23.8103, lon: 90.4125, asset_type: "vehicle", callsign: "T1" });
    expect(BigInt(row.h3_cell)).toBe(latLngToCellBigInt(23.8103, 90.4125, H3_RES));
  });

  it("stores v2 Protobuf fixes from the gateway next to v1 JSON ones", async () => {
    const schemaId = await registerTelemetrySchema(schemaRegistryFromEnv());
    const gateway = buildGateway({
      producer,
      encode: telemetryEncoder("protobuf", schemaId),
      idempotency: new MemoryIdempotencyStore(60_000),
    });
    const res = await gateway.inject({
      method: "POST",
      url: "/v1/telemetry",
      payload: {
        source: `${SRC}-pb`,
        external_id: "van-9",
        asset_type: "vehicle",
        ts: at(300_250),
        lat: 23.75,
        lon: 90.39,
        heading_deg: 45,
        asset_metadata: { fleet: "north" },
      },
    });
    expect(res.statusCode).toBe(202);
    const row = await until(
      async () =>
        (
          await pool.query<{ ts: Date; lat: number; heading_deg: number | null }>(
            `SELECT t.ts, ST_Y(t.geom) AS lat, t.heading_deg FROM telemetry t WHERE t.source = $1`,
            [`${SRC}-pb`],
          )
        ).rows[0],
      (r) => r !== undefined,
    );
    expect(row).toMatchObject({ lat: 23.75, heading_deg: 45 });
    expect(row!.ts.toISOString()).toBe(at(300_250));
  });

  it("matches the database's own H3 function where the h3 extension is available", async () => {
    const available = await count("SELECT count(*) AS n FROM pg_available_extensions WHERE name = 'h3'");
    if (!available) return;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE EXTENSION IF NOT EXISTS h3");
      const mismatches = await client.query(
        `SELECT count(*) AS n FROM telemetry
         WHERE source = $1 AND h3_cell <> h3_lat_lng_to_cell(geom::point, $2)::bigint`,
        [SRC, H3_RES],
      );
      expect(Number(mismatches.rows[0].n)).toBe(0);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("treats a redelivered fix as a duplicate, not a new row", async () => {
    const dup: TelemetryEvent = {
      schema_version: 1,
      event_id: "redelivered",
      source: SRC,
      external_id: "truck-1",
      asset_type: "vehicle",
      callsign: "T1-NEW",
      ts: at(0),
      lat: 23.8103,
      lon: 90.4125,
    };
    const before = writer.stats.duplicates;
    await producer.send({
      topic: Topics.TelemetryRaw,
      messages: [{ key: `${SRC}:truck-1`, value: encodeTelemetryMessage(dup) }],
    });
    await until(async () => writer.stats.duplicates, (v) => v > before);
    expect(await count("SELECT count(*) AS n FROM telemetry WHERE source = $1", [SRC])).toBe(3);
    // The asset still picks up its new callsign.
    const cs = await pool.query("SELECT callsign FROM assets WHERE source = $1 AND external_id = 'truck-1'", [SRC]);
    expect(cs.rows[0].callsign).toBe("T1-NEW");
  });

  it("sends undecodable or invalid messages to the DLQ with the reason", async () => {
    await producer.send({
      topic: Topics.TelemetryRaw,
      messages: [
        { key: `${SRC}:bad-json`, value: Buffer.from("{oops") },
        { key: `${SRC}:bad-lat`, value: Buffer.from(JSON.stringify({ schema_version: 1, lat: 999 })) },
        // A registry frame around bytes that aren't a telemetry event.
        { key: `${SRC}:bad-proto`, value: Buffer.from([0, 0, 0, 0, 1, 0, 0xff, 0xff, 0xff]) },
      ],
    });
    const seen = await until(
      async () => dlqSeen.filter((m) => m.key?.startsWith(SRC)),
      (v) => v.length >= 3,
    );
    expect(seen.map((m) => m.key).sort()).toEqual([`${SRC}:bad-json`, `${SRC}:bad-lat`, `${SRC}:bad-proto`]);
    expect(seen.find((m) => m.key === `${SRC}:bad-proto`)!.error).toContain("Protobuf");
    expect(seen.find((m) => m.key === `${SRC}:bad-json`)!.error).toContain("invalid JSON");
  });

  it("OpenSky adapter (fixture replay) lands aircraft as assets", async () => {
    const source = `${SRC}-sky`;
    const poller = new OpenSkyPoller({ source: new ReplaySource(parseStatesResponse(JSON.parse(readFileSync(FIXTURE, "utf8")))), producer, intervalMs: 10_000, assetSource: source });
    expect(await poller.tick()).toEqual({ fetched: 14, produced: 13 });
    const n = await until(
      () => count("SELECT count(*) AS n FROM telemetry WHERE source = $1", [source]),
      (v) => v >= 13,
    );
    expect(n).toBe(13);
    const aircraft = await count(
      "SELECT count(*) AS n FROM assets WHERE source = $1 AND asset_type = 'aircraft' AND metadata ? 'origin_country'",
      [source],
    );
    expect(aircraft).toBe(13);
    const latest = await count("SELECT count(*) AS n FROM asset_latest_position WHERE source = $1", [source]);
    expect(latest).toBe(13);

    // What the map asks for: the fixture's aircraft over Switzerland, with heading.
    const api = buildQueryApi({ store: new PgLatestPositionStore(pool) });
    const res = await api.inject({ url: `/v1/assets/latest?bbox=5.9,45.8,10.5,47.8&source=${source}` });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { count: number; assets: { asset_type: string; heading_deg: number | null }[] };
    expect(body.count).toBe(13);
    expect(body.assets.every((a) => a.asset_type === "aircraft" && a.heading_deg !== null)).toBe(true);
  });
});
