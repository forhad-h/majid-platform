/**
 * Plan 13: poison messages and the DLQ tools. A fix the contract accepts but the
 * database rejects (an altitude too big for a REAL column) goes to the DLQ with a
 * `db:` error while the rest of its batch is written; a DLQ entry can be sent back.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assetKey, encodeTelemetryMessage, Topics, type TelemetryEvent } from "@majid/contracts";
import { createPool, migrate, type Pool } from "@majid/db";
import { createIdempotentProducer, createKafka, ensureTopics, type Consumer, type Kafka, type Producer } from "@majid/kafka";
import { TelemetryWriter } from "../../services/telemetry-writer/src/consumer.ts";
import { TelemetryRepository } from "../../services/telemetry-writer/src/repository.ts";
import { readDlq, replayDlq } from "../../services/telemetry-writer/src/dlq.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SOURCE = `it-dlq-${run}`;

let pool: Pool;
let kafka: Kafka;
let producer: Producer;
let writer: TelemetryWriter;

const fix = (external_id: string, s: number, over: Partial<TelemetryEvent> = {}): TelemetryEvent => ({
  schema_version: 1,
  event_id: `${external_id}:${s}`,
  source: SOURCE,
  external_id,
  asset_type: "vehicle",
  ts: new Date(Date.now() - 60_000 + s * 1000).toISOString(),
  lat: 47.37,
  lon: 8.54,
  ...over,
});

async function until(ok: () => Promise<boolean>, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await ok()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}
const stored = async () =>
  Number((await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM telemetry WHERE source = $1", [SOURCE])).rows[0]!.n);

beforeAll(async () => {
  pool = createPool();
  await migrate(pool);
  kafka = createKafka(`it-dlq-${run}`);
  await ensureTopics(kafka);
  producer = createIdempotentProducer(kafka);
  await producer.connect();
  writer = new TelemetryWriter({
    kafka,
    repository: new TelemetryRepository(pool, 8),
    groupId: `it-dlq-writer-${run}`,
    fromBeginning: false,
  });
  const joined = new Promise<void>((r) => {
    const c = (writer as unknown as { consumer: Consumer }).consumer;
    c.on(c.events.GROUP_JOIN, () => r());
  });
  await writer.start();
  await joined;
});

afterAll(async () => {
  await writer?.stop();
  await producer?.disconnect();
  await pool.query("DELETE FROM telemetry WHERE source = $1", [SOURCE]);
  await pool.query("DELETE FROM assets WHERE source = $1", [SOURCE]);
  await pool.end();
});

describe("poison messages", () => {
  it("dead-letters the row the database rejects and writes the rest of the batch", async () => {
    const events = [fix("van-a", 0), fix("van-a", 1), fix("van-p", 2, { altitude_m: 1e300 }), fix("van-a", 3), fix("van-a", 4)];
    // One key, so all five land on one partition and in one batch.
    await producer.send({ topic: Topics.TelemetryRaw, messages: events.map((e) => ({ key: SOURCE, value: encodeTelemetryMessage(e) })) });
    expect(await until(async () => (await stored()) === 4)).toBe(true);

    let entries: Awaited<ReturnType<typeof readDlq>> = [];
    await until(
      async () => (entries = (await readDlq(kafka, { errorContains: "db: " })).filter((e) => e.value?.includes(SOURCE))).length === 1,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.error).toMatch(/^db: .*out of range/);
    expect(entries[0]!.sourceTopic).toBe(Topics.TelemetryRaw);
    expect(writer.stats.deadLettered).toBeGreaterThanOrEqual(1);
  });
});

describe("DLQ replay", () => {
  it("sends a fixed entry back to telemetry.raw, where the writer stores it", async () => {
    // Stands in for a message rejected earlier for a reason that has since been fixed.
    const event = fix("van-r", 10);
    await producer.send({
      topic: Topics.TelemetryDlq,
      messages: [
        { key: assetKey(event), value: encodeTelemetryMessage(event), headers: { "x-error": `it ${run}: device was not registered yet` } },
      ],
    });
    const entries = await readDlq(kafka, { errorContains: `it ${run}` });
    expect(entries).toHaveLength(1);
    const before = await stored();
    expect(await replayDlq(kafka, entries)).toBe(1);
    expect(await until(async () => (await stored()) === before + 1)).toBe(true);
    const again = await readDlq(kafka, { errorContains: `it ${run}` });
    expect(again).toHaveLength(1); // the DLQ keeps its history
  });
});
