/**
 * Plan 08 in TimescaleDB: compression, retention and the per-minute rollup are set
 * up, and the writer still works against compressed chunks (a late fix is stored, a
 * redelivered one is still a duplicate).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TelemetryEvent } from "@majid/contracts";
import { createPool, migrate, type Pool } from "@majid/db";
import { TelemetryRepository } from "../../services/telemetry-writer/src/repository.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SRC = `ret-it-${run}`;
let pool: Pool;
let repo: TelemetryRepository;

// Three days ago, at a whole minute: in a chunk old enough to compress.
const base = Math.floor((Date.now() - 3 * 86_400_000) / 60_000) * 60_000;
const fix = (secs: number, speed: number): TelemetryEvent => ({
  schema_version: 1,
  event_id: `${SRC}:${secs}`,
  source: SRC,
  external_id: "truck-1",
  asset_type: "vehicle",
  ts: new Date(base + secs * 1000).toISOString(),
  lat: 23.81 + secs / 1e5,
  lon: 90.41,
  speed_mps: speed,
});

beforeAll(async () => {
  pool = createPool();
  await migrate(pool);
  repo = new TelemetryRepository(pool, 8);
});

afterAll(async () => {
  await pool.query("DELETE FROM telemetry WHERE source = $1", [SRC]);
  await pool.query("DELETE FROM assets WHERE source = $1", [SRC]);
  await pool.end();
});

describe("retention and compression", () => {
  it("has compression after 1 day, retention after 7, and the rollup's refresh and retention", async () => {
    // hypertable_name is the view's name for a continuous aggregate's policies.
    const jobs = await pool.query<{ proc_name: string; hypertable_name: string; config: Record<string, string> }>(
      "SELECT proc_name, hypertable_name, config FROM timescaledb_information.jobs WHERE hypertable_name IN ('telemetry', 'telemetry_1m')",
    );
    const byProc = (p: string, t: string) => jobs.rows.find((j) => j.proc_name === p && j.hypertable_name === t);
    expect(byProc("policy_compression", "telemetry")?.config.compress_after).toBe("1 day");
    expect(byProc("policy_retention", "telemetry")?.config.drop_after).toBe("7 days");
    expect(byProc("policy_refresh_continuous_aggregate", "telemetry_1m")?.config).toMatchObject({ start_offset: "03:00:00", end_offset: "00:01:00" });
    expect(byProc("policy_retention", "telemetry_1m")?.config.drop_after).toBe("90 days");
  });

  it("stores late fixes into a compressed chunk and still skips redelivered ones", async () => {
    const first = [fix(0, 10), fix(20, 12), fix(40, 14), fix(65, 3)];
    expect((await repo.write(first)).inserted).toBe(4);

    const chunks = await pool.query<{ c: string }>(
      "SELECT show_chunks('telemetry', older_than => INTERVAL '1 day', newer_than => $1::timestamptz) AS c",
      [new Date(base - 86_400_000)],
    );
    expect(chunks.rows.length).toBeGreaterThan(0);
    for (const { c } of chunks.rows) await pool.query("SELECT compress_chunk($1, if_not_compressed => true)", [c]);
    const compressed = await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM timescaledb_information.chunks
       WHERE hypertable_name = 'telemetry' AND is_compressed AND range_start <= $1 AND range_end > $1`,
      [new Date(base)],
    );
    expect(Number(compressed.rows[0]!.n)).toBe(1);

    const again = await repo.write([...first, fix(50, 8)]);
    expect(again).toMatchObject({ inserted: 1, duplicates: 4 });
    const n = await pool.query<{ n: string }>("SELECT count(*) AS n FROM telemetry WHERE source = $1", [SRC]);
    expect(Number(n.rows[0]!.n)).toBe(5);
  });

  it("rolls fixes up per asset per minute", async () => {
    await pool.query("CALL refresh_continuous_aggregate('telemetry_1m', $1::timestamptz, $2::timestamptz)", [
      new Date(base - 60_000),
      new Date(base + 180_000),
    ]);
    const r = await pool.query<{ bucket: Date; fixes: string; max_speed_mps: number }>(
      `SELECT m.bucket, m.fixes, m.max_speed_mps FROM telemetry_1m m JOIN assets a ON a.id = m.asset_id
       WHERE a.source = $1 ORDER BY m.bucket`,
      [SRC],
    );
    expect(r.rows.map((x) => [x.bucket.getTime() - base, Number(x.fixes), x.max_speed_mps])).toEqual([
      [0, 4, 14],
      [60_000, 1, 3],
    ]);
  });
});
