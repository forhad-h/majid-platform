/**
 * Plan 08's analytics path against the dev stack: telemetry.raw (v1 JSON and v2
 * Protobuf) copied into ClickHouse by the sink, rolled up per day and hour, and a
 * re-inserted batch kept once. Needs CLICKHOUSE_URL (default :8123).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assetKey, encodeTelemetryMessage, telemetryEncoder, Topics, type TelemetryEvent } from "@majid/contracts";
import { clickHouseFromEnv, dailySummary, hourlyActivity, migrateClickHouse, rebuildRollups, toRow } from "@majid/analytics";
import { createIdempotentProducer, createKafka, ensureTopics, registerTelemetrySchema, schemaRegistryFromEnv, type Producer } from "@majid/kafka";
import { AnalyticsSink } from "../../services/analytics-sink/src/sink.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SRC = `an-it-${run}`;
const ch = clickHouseFromEnv();
let sink: AnalyticsSink;
let producer: Producer;
const now = Date.now() - 60_000;

const fix = (i: number): TelemetryEvent => ({
  schema_version: 1,
  event_id: `${SRC}:${i}`,
  source: SRC,
  external_id: `v${i % 3}`,
  asset_type: "vehicle",
  ts: new Date(now + i * 1000).toISOString(),
  lat: 47 + i / 1000,
  lon: 8,
  speed_mps: 10 + i,
});

const count = async (final = false) =>
  Number((await ch.query<{ n: number }>(`SELECT count() AS n FROM telemetry ${final ? "FINAL" : ""} WHERE source = {s:String}`, { s: SRC })).rows[0]!.n);

beforeAll(async () => {
  await migrateClickHouse(ch);
  const kafka = createKafka(`it-analytics-${run}`);
  await ensureTopics(kafka);
  producer = createIdempotentProducer(kafka);
  await producer.connect();
  sink = new AnalyticsSink({ kafka, clickhouse: ch, groupId: `it-analytics-${run}`, fromBeginning: false });
  const joined = new Promise<void>((r) => sink.consumerForTests.on(sink.consumerForTests.events.GROUP_JOIN, () => r()));
  await sink.start();
  await joined;
});

afterAll(async () => {
  await sink?.stop();
  await producer?.disconnect();
  for (const t of ["telemetry", "telemetry_daily", "telemetry_hourly"]) {
    await ch.command(`ALTER TABLE ${t} DELETE WHERE source = {s:String} SETTINGS mutations_sync = 1`, { s: SRC });
  }
});

describe("analytics sink and rollups", () => {
  it("copies v1 and v2 fixes from Kafka into ClickHouse", async () => {
    const encode = telemetryEncoder("protobuf", await registerTelemetrySchema(schemaRegistryFromEnv()));
    const events = Array.from({ length: 30 }, (_, i) => fix(i));
    await producer.send({
      topic: Topics.TelemetryRaw,
      messages: events.map((e, i) => ({ key: assetKey(e), value: i % 2 ? encode(e) : encodeTelemetryMessage(e) })),
    });
    const deadline = Date.now() + 30_000;
    while ((await count()) < 30 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
    expect(await count()).toBe(30);
  });

  it("rolls the fixes up per day and per hour", async () => {
    const daily = (await dailySummary(ch, 2, SRC)).rows;
    expect(daily.reduce((s, r) => s + Number(r.fixes), 0)).toBe(30);
    expect(Number(daily.at(-1)!.assets)).toBe(3);
    const hourly = (await hourlyActivity(ch, 1, SRC)).rows;
    expect(hourly.reduce((s, r) => s + Number(r.fixes), 0)).toBe(30);
  });

  it("counts each fix once when copies arrive again (a failover copy or a redelivered batch)", async () => {
    const before = sink.stats.duplicates;
    const events = Array.from({ length: 30 }, (_, i) => fix(i));
    await producer.send({ topic: Topics.TelemetryRaw, messages: events.map((e) => ({ key: assetKey(e), value: encodeTelemetryMessage(e) })) });
    const deadline = Date.now() + 30_000;
    while (sink.stats.duplicates - before < 30 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
    expect(sink.stats.duplicates - before).toBe(30);
    expect(await count()).toBe(30); // not even an unmerged copy
    const daily = (await dailySummary(ch, 2, SRC)).rows;
    expect(daily.reduce((s, r) => s + Number(r.fixes), 0)).toBe(30);
    const hourly = (await hourlyActivity(ch, 1, SRC)).rows;
    expect(hourly.reduce((s, r) => s + Number(r.fixes), 0)).toBe(30);
  });

  it("keeps one row per fix when a batch is inserted again, and a rebuild fixes the rollups", async () => {
    // Straight into ClickHouse, past the sink: the raw table merges the copies, the rollups count them.
    await ch.insert("telemetry", Array.from({ length: 30 }, (_, i) => toRow(fix(i), 8)));
    expect(await count(true)).toBe(30);
    const fixesPerDay = async () => (await dailySummary(ch, 2, SRC)).rows.reduce((s, r) => s + Number(r.fixes), 0);
    expect(await fixesPerDay()).toBe(60);
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const r = await rebuildRollups(ch, { from: day(now), to: day(now + 30_000 + 86_400_000), source: SRC });
    expect(r.fixes).toBe(30);
    expect(await fixesPerDay()).toBe(30);
    expect((await hourlyActivity(ch, 1, SRC)).rows.reduce((s, x) => s + Number(x.fixes), 0)).toBe(30);
    expect(Number((await dailySummary(ch, 2, SRC)).rows.at(-1)!.assets)).toBe(3);
  });
});
