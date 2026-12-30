/**
 * Archives older fixes from ClickHouse to object storage: one Parquet file per day
 * and source (`<url>/telemetry/day=YYYY-MM-DD/source=<source>/fixes.parquet`, Hive
 * style), written by ClickHouse itself with its s3 table function, so the rows never
 * pass through this process. Any S3-compatible store works: AWS S3, MinIO, RustFS.
 *
 * Each (day, source) is exported from `telemetry FINAL` (each fix once), read back
 * to count the rows, and recorded in `telemetry_archive`. A later run exports a day
 * again only when ClickHouse holds a different number of fixes for it (late fixes),
 * overwriting the file, so running it twice changes nothing. ClickHouse keeps its
 * own 400 days; the archive is the copy that outlives them.
 */
import type { ClickHouse } from "./client.ts";
import { sqlString } from "./dedup.ts";

export interface ArchiveTarget {
  /**
   * Bucket and optional prefix as ClickHouse reaches it, e.g.
   * `http://s3:9000/majid-archive` or `https://majid-archive.s3.eu-central-1.amazonaws.com`.
   */
  url: string;
  /** Keys for the store; leave both out to use the ClickHouse server's own credentials (an instance role). */
  accessKeyId?: string;
  secretAccessKey?: string;
}

export interface ArchiveOptions {
  /** Archive days at least this old (default 30). Today is never archived. */
  olderThanDays?: number;
  /** Only this source (default: every source). */
  source?: string;
  now?: Date;
  /** List what would be archived, write nothing. */
  dryRun?: boolean;
}

export interface ArchivedDay {
  day: string;
  source: string;
  fixes: number;
  uri: string;
}

/** The Parquet columns, in order: what a reader of the archive gets. */
const COLUMNS: [string, string][] = [
  ["ts", "DateTime64(3, 'UTC')"],
  ["source", "String"],
  ["external_id", "String"],
  ["asset_type", "String"],
  ["callsign", "Nullable(String)"],
  ["lat", "Float64"],
  ["lon", "Float64"],
  ["speed_mps", "Nullable(Float32)"],
  ["heading_deg", "Nullable(Float32)"],
  ["altitude_m", "Nullable(Float32)"],
  ["h3_cell", "UInt64"],
  ["event_id", "String"],
];
export const ARCHIVE_COLUMNS = COLUMNS.map(([n, t]) => `${n} ${t}`).join(", ");
const COLUMN_NAMES = COLUMNS.map(([n]) => n);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE = /^[A-Za-z0-9._-]{1,64}$/;

export function archiveTargetFromEnv(env: NodeJS.ProcessEnv = process.env): ArchiveTarget {
  const url = env.ARCHIVE_S3_URL;
  if (!url) throw new Error("ARCHIVE_S3_URL is not set (the bucket as ClickHouse reaches it, e.g. http://s3:9000/majid-archive)");
  const accessKeyId = env.ARCHIVE_S3_ACCESS_KEY || undefined;
  const secretAccessKey = env.ARCHIVE_S3_SECRET_KEY || undefined;
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) throw new Error("set both ARCHIVE_S3_ACCESS_KEY and ARCHIVE_S3_SECRET_KEY, or neither");
  return { url, accessKeyId, secretAccessKey };
}

/** Where one day's fixes of one source go. */
export function archiveUri(target: ArchiveTarget, day: string, source: string): string {
  if (!DAY.test(day)) throw new Error(`not a day: ${day}`);
  if (!SOURCE.test(source)) throw new Error(`source ${JSON.stringify(source)} can't name an archive file`);
  return `${target.url.replace(/\/+$/, "")}/telemetry/day=${day}/source=${source}/fixes.parquet`;
}

/** The s3 table function for a path or glob; ClickHouse hides the secret in its logs. */
export function s3Function(target: ArchiveTarget, uri: string, structure = ARCHIVE_COLUMNS): string {
  const keys = target.accessKeyId ? `, ${sqlString(target.accessKeyId)}, ${sqlString(target.secretAccessKey ?? "")}` : "";
  return `s3(${sqlString(uri)}${keys}, 'Parquet', ${sqlString(structure)})`;
}

/** Every file of the archive, for reading it back: `SELECT ... FROM <this>`. */
export function archiveGlob(target: ArchiveTarget): string {
  return `${target.url.replace(/\/+$/, "")}/telemetry/day=*/source=*/fixes.parquet`;
}

/** The (day, source) pairs old enough to archive whose file is missing or out of date. */
export async function daysToArchive(ch: Pick<ClickHouse, "query">, opts: ArchiveOptions = {}): Promise<{ day: string; source: string; fixes: number }[]> {
  const olderThan = opts.olderThanDays ?? 30;
  if (!Number.isInteger(olderThan) || olderThan < 1) throw new Error("olderThanDays must be a whole number of days, at least 1");
  const cutoff = new Date((opts.now ?? new Date()).getTime() - olderThan * 86_400_000).toISOString().slice(0, 10);
  const params: Record<string, string> = { cutoff, ...(opts.source ? { source: opts.source } : {}) };
  const bySource = opts.source ? "AND source = {source:String}" : "";
  const { rows } = await ch.query<{ day: string; source: string; fixes: number | string }>(
    `SELECT toString(t.day) AS day, t.source AS source, t.fixes AS fixes
     FROM (
       SELECT toDate(ts) AS day, toString(source) AS source, count() AS fixes
       FROM telemetry FINAL
       WHERE ts < toDateTime64({cutoff:String}, 3, 'UTC') ${bySource}
       GROUP BY day, source
     ) AS t
     LEFT JOIN (
       SELECT day, toString(source) AS source, argMax(fixes, archived_at) AS fixes
       FROM telemetry_archive GROUP BY day, source
     ) AS a ON t.day = a.day AND t.source = a.source
     WHERE a.fixes != t.fixes
     ORDER BY day, source`,
    params,
  );
  return rows.map((r) => ({ day: r.day, source: r.source, fixes: Number(r.fixes) }));
}

/** Writes one day of one source, reads the file back and records it. */
export async function archiveDay(ch: Pick<ClickHouse, "command" | "query">, target: ArchiveTarget, day: string, source: string): Promise<ArchivedDay> {
  const uri = archiveUri(target, day, source);
  const params = { day, source };
  await ch.command(
    `INSERT INTO FUNCTION ${s3Function(target, uri)}
     SELECT ${COLUMN_NAMES.join(", ")} FROM telemetry FINAL
     WHERE toDate(ts) = toDate({day:String}) AND source = {source:String}
     ORDER BY external_id, ts
     SETTINGS s3_truncate_on_insert = 1`,
    params,
  );
  const { rows } = await ch.query<{ n: number | string }>(`SELECT count() AS n FROM ${s3Function(target, uri)}`);
  const fixes = Number(rows[0]?.n ?? 0);
  if (fixes === 0) throw new Error(`archive file ${uri} reads back empty`);
  await ch.command(
    `INSERT INTO telemetry_archive (day, source, fixes, uri) VALUES (toDate({day:String}), {source:String}, {fixes:UInt64}, {uri:String})`,
    { ...params, fixes, uri },
  );
  return { day, source, fixes, uri };
}

/** Archives every (day, source) that needs it, oldest first. */
export async function archiveOldDays(
  ch: Pick<ClickHouse, "command" | "query">,
  target: ArchiveTarget,
  opts: ArchiveOptions = {},
): Promise<{ archived: ArchivedDay[]; skipped: { day: string; source: string; why: string }[] }> {
  const todo = await daysToArchive(ch, opts);
  const archived: ArchivedDay[] = [];
  const skipped: { day: string; source: string; why: string }[] = [];
  for (const t of todo) {
    if (!SOURCE.test(t.source)) {
      skipped.push({ day: t.day, source: t.source, why: "source name can't name a file" });
      continue;
    }
    if (opts.dryRun) {
      archived.push({ ...t, uri: archiveUri(target, t.day, t.source) });
      continue;
    }
    archived.push(await archiveDay(ch, target, t.day, t.source));
  }
  return { archived, skipped };
}
