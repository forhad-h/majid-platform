/**
 * Plan 13 demo: state changes reach Kafka exactly once through the outbox, even when
 * the relay is killed mid-batch. The relay runs as a real child process; crash
 * injection makes it exit hard right after a Kafka commit (before the database
 * mark) and inside an open Kafka transaction (before the commit).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Topics } from "@majid/contracts";
import { createPool, enqueueOutbox, migrate, withTransaction, type Pool } from "@majid/db";
import { createKafka, ensureTopics, type Consumer } from "@majid/kafka";
import { PgGeofenceStore } from "@majid/geofences";
import { PgDeviceRegistry } from "../../services/ingest-gateway/src/devices.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const N = 300;

let pool: Pool;
let consumer: Consumer;
const seen: { key: string; type: string | undefined; seq: number | null; partition: number; outboxId: string }[] = [];

async function until(ok: () => Promise<boolean> | boolean, timeoutMs = 60_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await ok()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/** Runs the relay; resolves with its exit code. Stops it with SIGTERM when `stopWhen` holds. */
function runRelay(env: Record<string, string>, stopWhen?: () => Promise<boolean>): Promise<number | null> {
  const child = spawn(process.execPath, ["--import", "tsx", "services/outbox-relay/src/main.ts"], {
    cwd: ROOT,
    env: { ...process.env, OUTBOX_BATCH: "50", OUTBOX_IDLE_MS: "100", OUTBOX_TRANSACTIONAL_ID: `it-relay-${run}`, ...env },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  if (stopWhen) {
    void until(stopWhen, 90_000).then(() => child.kill("SIGTERM"));
  }
  return exited;
}

const mine = (sql: string) => pool.query<{ n: string }>(sql, [`it-${run}:%`]).then((r) => Number(r.rows[0]!.n));

beforeAll(async () => {
  pool = createPool();
  await migrate(pool);
  const kafka = createKafka(`it-outbox-${run}`);
  await ensureTopics(kafka);
  consumer = kafka.consumer({ groupId: `it-outbox-watch-${run}` }); // read_committed by default
  await consumer.connect();
  await consumer.subscribe({ topic: Topics.StateChanges, fromBeginning: false });
  const joined = new Promise<void>((r) => consumer.on(consumer.events.GROUP_JOIN, () => r()));
  await consumer.run({
    eachMessage: async ({ partition, message }) => {
      const key = message.key?.toString() ?? "";
      if (!key.includes(run)) return;
      const body = JSON.parse(message.value!.toString()) as { seq?: number };
      seen.push({
        key,
        type: message.headers?.["x-event-type"]?.toString(),
        seq: body.seq ?? null,
        partition,
        outboxId: message.headers?.["x-outbox-id"]?.toString() ?? "",
      });
    },
  });
  await joined;
});

afterAll(async () => {
  await consumer?.disconnect();
  await pool.query("DELETE FROM outbox WHERE msg_key LIKE $1", [`%${run}%`]);
  await pool.query("DELETE FROM devices WHERE device_id = $1", [`it-dev-${run}`]);
  await pool.end();
});

describe("outbox writes", () => {
  it("records geofence and device changes in the same transaction as the change", async () => {
    const store = new PgGeofenceStore(pool);
    const g = await store.create({
      name: `it-${run}`,
      polygon: {
        type: "Polygon",
        coordinates: [
          [
            [8.5, 47.3],
            [8.6, 47.3],
            [8.6, 47.4],
            [8.5, 47.4],
            [8.5, 47.3],
          ],
        ],
      },
    });
    await store.update(g.id, { name: `it-${run}-renamed` });
    await store.delete(g.id);
    const registry = new PgDeviceRegistry(pool, 0);
    const device = `it-dev-${run}`;
    await registry.upsert({
      device_id: device,
      source: "fleet-http",
      external_id: device,
      asset_type: "vehicle",
      cert_fingerprint: null,
      rate_limit_rps: null,
    });
    await registry.setStatus(device, "revoked");
    // The relay test below relays these too; rename the keys so they carry the run id.
    const rows = await pool.query<{ msg_key: string; payload: string; headers: Record<string, string> }>(
      "SELECT msg_key, payload, headers FROM outbox WHERE msg_key IN ($1, $2) ORDER BY id",
      [`geofence:${g.id}`, `device:${device}`],
    );
    expect(rows.rows.map((r) => r.headers["x-event-type"])).toEqual([
      "geofence.created",
      "geofence.updated",
      "geofence.deleted",
      "device.upserted",
      "device.status_changed",
    ]);
    expect(JSON.parse(rows.rows[1]!.payload).data.name).toBe(`it-${run}-renamed`);
    await pool.query("DELETE FROM outbox WHERE msg_key = $1", [`geofence:${g.id}`]);
  });

  it("leaves no event behind when the transaction rolls back", async () => {
    await expect(
      withTransaction(pool, async (client) => {
        await enqueueOutbox(client, [{ topic: Topics.StateChanges, key: `it-${run}:rollback`, payload: { seq: -1 } }]);
        throw new Error("change failed");
      }),
    ).rejects.toThrow("change failed");
    expect(await mine("SELECT count(*)::text AS n FROM outbox WHERE msg_key LIKE $1")).toBe(0);
  });
});

describe("outbox relay killed mid-batch", () => {
  it("delivers every event exactly once, in order", { timeout: 180_000 }, async () => {
    // Make the ids cross a power of ten (…999 to …1000), where ordering by text would break.
    const cur = Number((await pool.query<{ v: string }>("SELECT nextval('outbox_id_seq')::text AS v")).rows[0]!.v);
    let p = 1000;
    while (p - N / 2 <= cur) p *= 10;
    await pool.query("SELECT setval('outbox_id_seq', $1)", [p - N / 2 - 1]);
    await enqueueOutbox(
      pool,
      Array.from({ length: N }, (_, seq) => ({
        topic: Topics.StateChanges,
        key: `it-${run}:${seq % 7}`,
        payload: { seq, run },
        headers: { "x-event-type": "it.sequence" },
      })),
    );

    // 1. Dies right after its 2nd Kafka commit, before marking those rows in the database.
    expect(await runRelay({ OUTBOX_CRASH_AFTER_COMMIT: "2" })).toBe(87);
    const leftAfterFirst = await mine("SELECT count(*)::text AS n FROM outbox WHERE msg_key LIKE $1 AND published_at IS NULL");
    expect(leftAfterFirst).toBeGreaterThan(N - 100); // the committed batch still looks unpublished

    // 2. Recovers, then dies inside its 2nd transaction, before the commit.
    expect(await runRelay({ OUTBOX_CRASH_BEFORE_COMMIT: "2" })).toBe(86);

    // 3. Recovers and drains the rest.
    const pendingMine = () => mine("SELECT count(*)::text AS n FROM outbox WHERE msg_key LIKE $1 AND published_at IS NULL");
    const code = await runRelay({}, async () => (await pendingMine()) === 0 && seen.filter((s) => s.seq !== null).length >= N);
    expect(code).toBe(0);
    await new Promise((r) => setTimeout(r, 1_000)); // anything sent twice would arrive by now

    const seqs = seen.filter((s) => s.type === "it.sequence").map((s) => s.seq!);
    expect(seqs).toHaveLength(N);
    expect(new Set(seqs).size).toBe(N);
    expect([...seqs].sort((a, b) => a - b)).toEqual(Array.from({ length: N }, (_, i) => i));
    // Per key (and so per partition) the events arrive in the order they were written.
    for (let k = 0; k < 7; k++) {
      const forKey = seen.filter((s) => s.key === `it-${run}:${k}`).map((s) => s.seq!);
      expect(forKey).toEqual([...forKey].sort((a, b) => a - b));
    }
    expect(new Set(seen.map((s) => s.outboxId)).size).toBe(seen.length);
  });
});
