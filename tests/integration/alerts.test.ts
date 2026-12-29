/**
 * Plan 09 against the dev stack: a geofence stored through the API's store, the
 * alert engine consuming telemetry.raw, alerts in the table and on the `alerts`
 * topic, and a geofence created while the engine runs being picked up.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assetKey, telemetryEncoder, Topics, type TelemetryEvent } from "@majid/contracts";
import { createPool, migrate, type Pool } from "@majid/db";
import { PgGeofenceStore, type AlertEvent } from "@majid/geofences";
import { createIdempotentProducer, createKafka, ensureTopics, registerTelemetrySchema, schemaRegistryFromEnv, type Consumer, type Producer } from "@majid/kafka";
import type { GeoJsonPolygon } from "bayt-al-hikma/geo";
import { AlertEngine } from "../../services/alert-engine/src/engine.ts";
import { PgAssetStateStore } from "../../services/alert-engine/src/state-store.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SRC = `alert-it-${run}`;
const square = (lon: number, lat: number, d: number): GeoJsonPolygon => ({
  type: "Polygon",
  coordinates: [[[lon - d, lat - d], [lon + d, lat - d], [lon + d, lat + d], [lon - d, lat + d], [lon - d, lat - d]]],
});

let pool: Pool;
let store: PgGeofenceStore;
let engine: AlertEngine;
let producer: Producer;
let consumer: Consumer;
let encode: (e: TelemetryEvent) => Buffer;
let kafka: ReturnType<typeof createKafka>;
const onTopic: AlertEvent[] = [];
const created: string[] = [];
let t = Date.now() - 60_000;

const fix = (id: string, lat: number, lon: number, speed = 200): TelemetryEvent => ({
  schema_version: 1,
  event_id: `${id}:${t}`,
  source: SRC,
  external_id: id,
  asset_type: "aircraft",
  callsign: id.toUpperCase(),
  ts: new Date((t += 2000)).toISOString(),
  lat,
  lon,
  speed_mps: speed,
});
const send = (...events: TelemetryEvent[]) =>
  producer.send({ topic: Topics.TelemetryRaw, messages: events.map((e) => ({ key: assetKey(e), value: encode(e) })) });

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let v = await fn();
  while (!ok(v) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    v = await fn();
  }
  return v;
}
const alertsFor = async (id: string) =>
  (await pool.query<{ kind: string; geofence_id: string | null; message: string }>(
    "SELECT kind, geofence_id, message FROM alerts WHERE asset_key = $1 ORDER BY event_ts, kind",
    [`${SRC}:${id}`],
  )).rows;

async function startEngine(): Promise<void> {
  engine = new AlertEngine({ kafka, store, groupId: `it-alert-engine-${run}`, reloadMs: 300, stateStore: new PgAssetStateStore(pool) });
  const joined = new Promise<void>((r) => engine.consumerForTests.on(engine.consumerForTests.events.GROUP_JOIN, () => r()));
  await engine.start();
  await joined;
}

beforeAll(async () => {
  pool = createPool();
  await migrate(pool);
  store = new PgGeofenceStore(pool);
  kafka = createKafka(`it-alerts-${run}`);
  await ensureTopics(kafka);
  producer = createIdempotentProducer(kafka);
  await producer.connect();
  encode = telemetryEncoder("protobuf", await registerTelemetrySchema(schemaRegistryFromEnv()));

  created.push((await store.create({ name: `Airport ${run}`, polygon: square(8.55, 47.46, 0.05) })).id);

  consumer = kafka.consumer({ groupId: `it-alerts-topic-${run}` });
  await consumer.connect();
  await consumer.subscribe({ topic: Topics.Alerts, fromBeginning: false });
  const topicJoined = new Promise<void>((r) => consumer.on(consumer.events.GROUP_JOIN, () => r()));
  await consumer.run({
    eachMessage: async ({ message }) => {
      const a = JSON.parse(message.value!.toString()) as AlertEvent;
      if (a.asset_key.startsWith(SRC)) onTopic.push(a);
    },
  });
  const engineJoined = startEngine();
  await Promise.all([topicJoined, engineJoined]);
});

afterAll(async () => {
  await engine?.stop();
  await consumer?.disconnect();
  await producer?.disconnect();
  for (const id of created) await store.delete(id);
  await pool.query("DELETE FROM alerts WHERE asset_key LIKE $1", [`${SRC}:%`]);
  await pool.query("DELETE FROM alert_engine_state WHERE asset_key LIKE $1", [`${SRC}:%`]);
  await pool?.end();
});

describe("alert engine", () => {
  it("stores and publishes enter and exit alerts for a geofence", async () => {
    await send(fix("swr1", 47.3, 8.55), fix("swr1", 47.44, 8.55), fix("swr1", 47.6, 8.55));
    const rows = await until(() => alertsFor("swr1"), (r) => r.length >= 2);
    expect(rows.map((r) => [r.kind, r.geofence_id])).toEqual([
      ["geofence_enter", created[0]],
      ["geofence_exit", created[0]],
    ]);
    expect(rows[0]!.message).toBe(`SWR1 entered Airport ${run}`);
    await until(async () => onTopic.filter((a) => a.asset_key === `${SRC}:swr1`), (a) => a.length >= 2);
    expect(onTopic.filter((a) => a.asset_key === `${SRC}:swr1`).map((a) => a.kind)).toEqual(["geofence_enter", "geofence_exit"]);
  });

  it("stores each alert once when a fix is evaluated again", async () => {
    const again = onTopic.filter((a) => a.asset_key === `${SRC}:swr1`);
    expect(await store.insertAlerts(again)).toBe(0);
    expect(await alertsFor("swr1")).toHaveLength(2);
  });

  it("picks up a geofence created while it runs", async () => {
    await send(fix("swr2", 46.0, 7.0));
    const g = await store.create({ name: `Late ${run}`, polygon: square(7.0, 46.2, 0.05) });
    created.push(g.id);
    await new Promise((r) => setTimeout(r, 1500)); // a couple of reload rounds
    await send(fix("swr2", 46.2, 7.0));
    const rows = await until(() => alertsFor("swr2"), (r) => r.length >= 1);
    expect(rows.map((r) => [r.kind, r.geofence_id])).toEqual([["geofence_enter", g.id]]);
  });

  it("alerts on a geofence across the antimeridian, stored and read back the short way round", async () => {
    const dateLine: GeoJsonPolygon = { type: "Polygon", coordinates: [[[179, -1], [-179, -1], [-179, 1], [179, 1], [179, -1]]] };
    const g = await store.create({ name: `Date line ${run}`, polygon: dateLine });
    created.push(g.id);
    expect((await store.get(g.id))!.polygon).toEqual(dateLine);
    await new Promise((r) => setTimeout(r, 1500));
    await send(fix("ship1", 0, -178), fix("ship1", 0, -179.5), fix("ship1", 0, 179.5), fix("ship1", 0, 178));
    const rows = await until(() => alertsFor("ship1"), (r) => r.length >= 2);
    expect(rows.map((r) => [r.kind, r.geofence_id])).toEqual([
      ["geofence_enter", g.id],
      ["geofence_exit", g.id],
    ]);
  });

  it("alerts on a sudden stop", async () => {
    await send(fix("van1", 40, 5, 15), fix("van1", 40.0001, 5, 0));
    const rows = await until(() => alertsFor("van1"), (r) => r.length >= 1);
    expect(rows.map((r) => [r.kind, r.geofence_id])).toEqual([["sudden_stop", null]]);
  });

  it("keeps asset state across a restart: leaving the geofence after it still alerts", async () => {
    await send(fix("swr3", 47.3, 8.55), fix("swr3", 47.45, 8.55));
    await until(() => alertsFor("swr3"), (r) => r.length >= 1);
    const saved = await until(
      async () => (await pool.query<{ inside: string[] }>("SELECT inside FROM alert_engine_state WHERE asset_key = $1", [`${SRC}:swr3`])).rows,
      (r) => r.length === 1 && r[0]!.inside.includes(created[0]!),
    );
    expect(saved[0]!.inside).toContain(created[0]);

    await engine.stop();
    await startEngine();
    await send(fix("swr3", 47.6, 8.55));
    const rows = await until(() => alertsFor("swr3"), (r) => r.length >= 2);
    expect(rows.map((r) => [r.kind, r.geofence_id])).toEqual([
      ["geofence_enter", created[0]],
      ["geofence_exit", created[0]],
    ]);
    expect(engine.stats.restored).toBeGreaterThan(0);
  });

  it("lists recent alerts and acknowledges one", async () => {
    const recent = await store.recentAlerts({ geofenceId: created[0], limit: 10 });
    const mine = recent.filter((a) => a.asset_key === `${SRC}:swr1`);
    expect(mine.map((a) => a.kind).sort()).toEqual(["geofence_enter", "geofence_exit"]);
    expect(mine[0]!.geofence_name).toBe(`Airport ${run}`);
    const acked = await store.acknowledge(mine[0]!.id);
    expect(acked?.acknowledged_at).not.toBeNull();
  });
});
