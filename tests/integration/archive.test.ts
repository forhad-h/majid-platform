/**
 * The archive of older fixes against the dev stack: ClickHouse writes each old day
 * of a source to the object store as Parquet (`make up` starts an S3-compatible
 * store and its bucket), the file reads back with every fix once, a second run
 * writes nothing, and a late fix makes its day go out again. Needs CLICKHOUSE_URL
 * and the store at ARCHIVE_S3_URL as ClickHouse reaches it (default the dev stack's).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { archiveGlob, archiveOldDays, clickHouseFromEnv, migrateClickHouse, s3Function, type ArchiveTarget } from "@majid/analytics";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SRC = `ar-it-${run}`;
const ch = clickHouseFromEnv();
// Each run writes under its own prefix, so runs never see each other's files.
const target: ArchiveTarget = {
  url: `${process.env.ARCHIVE_S3_URL ?? "http://s3:9000/majid-archive"}/it-${run}`,
  accessKeyId: process.env.ARCHIVE_S3_ACCESS_KEY ?? "majid-archive",
  secretAccessKey: process.env.ARCHIVE_S3_SECRET_KEY ?? "majid-archive-dev",
};
const DAY = 86_400_000;
const today = new Date(new Date().toISOString().slice(0, 10)).getTime();
const day = (back: number) => new Date(today - back * DAY).toISOString().slice(0, 10);

const row = (back: number, i: number, externalId = `v${i % 2}`) => ({
  ts: new Date(today - back * DAY + 3_600_000 + i * 1000).toISOString(),
  source: SRC,
  external_id: externalId,
  asset_type: "vehicle",
  callsign: null,
  lat: 47 + i / 1000,
  lon: 8,
  speed_mps: 10,
  heading_deg: null,
  altitude_m: null,
  h3_cell: 0,
  event_id: `${SRC}:${back}:${i}`,
});

const archived = async (): Promise<{ day: string; n: number }[]> => {
  const { rows } = await ch.query<{ day: string; n: number | string }>(
    `SELECT toString(toDate(ts)) AS day, count() AS n FROM ${s3Function(target, archiveGlob(target))} GROUP BY day ORDER BY day`,
  );
  return rows.map((r) => ({ day: r.day, n: Number(r.n) }));
};

beforeAll(async () => {
  await migrateClickHouse(ch);
  // 40 and 35 days back: old enough. 3 days back: not yet. One fix of 40 inserted twice.
  const rows = [...Array.from({ length: 5 }, (_, i) => row(40, i)), row(40, 0), ...Array.from({ length: 3 }, (_, i) => row(35, i)), row(3, 0)];
  await ch.insert("telemetry", rows);
});

afterAll(async () => {
  for (const t of ["telemetry", "telemetry_daily", "telemetry_hourly", "telemetry_archive"]) {
    await ch.command(`ALTER TABLE ${t} DELETE WHERE source = {s:String} SETTINGS mutations_sync = 1`, { s: SRC });
  }
});

describe("archive to object storage", () => {
  it("writes each old day once as Parquet and reads it back", async () => {
    const dry = await archiveOldDays(ch, target, { olderThanDays: 30, source: SRC, dryRun: true });
    expect(dry.archived.map((a) => [a.day, a.fixes])).toEqual([
      [day(40), 5],
      [day(35), 3],
    ]);
    expect(await archived().catch(() => [])).toEqual([]);

    const r = await archiveOldDays(ch, target, { olderThanDays: 30, source: SRC });
    expect(r.archived.map((a) => [a.day, a.fixes])).toEqual([
      [day(40), 5],
      [day(35), 3],
    ]);
    expect(r.archived[0]!.uri).toBe(`${target.url}/telemetry/day=${day(40)}/source=${SRC}/fixes.parquet`);
    expect(await archived()).toEqual([
      { day: day(40), n: 5 },
      { day: day(35), n: 3 },
    ]);

    // The file holds the columns of the raw table.
    const { rows } = await ch.query<{ external_id: string; lat: number; event_id: string }>(
      `SELECT external_id, lat, event_id FROM ${s3Function(target, r.archived[1]!.uri)} ORDER BY event_id LIMIT 1`,
    );
    expect(rows[0]).toEqual({ external_id: "v0", lat: 47, event_id: `${SRC}:35:0` });
  });

  it("writes nothing on a second run, and a day again once a late fix arrives", async () => {
    expect((await archiveOldDays(ch, target, { olderThanDays: 30, source: SRC })).archived).toEqual([]);
    await ch.insert("telemetry", [row(35, 9, "v-late")]);
    const r = await archiveOldDays(ch, target, { olderThanDays: 30, source: SRC });
    expect(r.archived.map((a) => [a.day, a.fixes])).toEqual([[day(35), 4]]);
    expect(await archived()).toEqual([
      { day: day(40), n: 5 },
      { day: day(35), n: 4 },
    ]);
  });
});
