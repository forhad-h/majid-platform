import type { ClickHouse } from "./client.ts";
import type { TelemetryRow } from "./rows.ts";

/**
 * Keeps a fix out of ClickHouse when `telemetry` already holds it, so the rollups
 * (filled by materialized views on every insert) count each fix once. A fix reaches
 * the sink twice when two regions accepted it during a failover (both copies are
 * mirrored to every region) or when a batch is redelivered after a crash.
 */

/** A string literal for ClickHouse SQL: backslashes and single quotes escaped. */
export function sqlString(s: string): string {
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** The fix key the raw table is ordered by: source, asset and time to the millisecond. */
export function fixKey(source: string, externalId: string, tsMs: number): string {
  return `${source}\u0000${externalId}\u0000${tsMs}`;
}

const rowMs = (r: Pick<TelemetryRow, "ts">) => Date.parse(r.ts);

/** The rows of a batch with repeats inside the batch dropped (first copy kept). */
export function uniqueRows<T extends Pick<TelemetryRow, "ts" | "source" | "external_id">>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of rows) {
    const k = fixKey(r.source, r.external_id, rowMs(r));
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

/**
 * The query that finds which of these fixes `telemetry` already holds. It reads
 * only the batch's assets (the table's sort key starts with source and asset) over
 * the batch's time span.
 */
export function existingKeysQuery(rows: readonly Pick<TelemetryRow, "ts" | "source" | "external_id">[]): string {
  const assets = new Map<string, [string, string]>();
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of rows) {
    assets.set(`${r.source}\u0000${r.external_id}`, [r.source, r.external_id]);
    const ms = rowMs(r);
    lo = Math.min(lo, ms);
    hi = Math.max(hi, ms);
  }
  const pairs = [...assets.values()].map(([s, e]) => `(${sqlString(s)}, ${sqlString(e)})`).join(", ");
  return `SELECT source, external_id, toUnixTimestamp64Milli(ts) AS ts_ms
FROM telemetry
WHERE (source, external_id) IN (${pairs})
  AND ts BETWEEN fromUnixTimestamp64Milli(${Math.trunc(lo)}, 'UTC') AND fromUnixTimestamp64Milli(${Math.trunc(hi)}, 'UTC')`;
}

export interface DedupResult<T> {
  rows: T[];
  /** Copies dropped: repeats inside the batch plus fixes already stored. */
  duplicates: number;
}

/** The rows of a batch that `telemetry` doesn't hold yet, each once. */
export async function newRows<T extends Pick<TelemetryRow, "ts" | "source" | "external_id">>(
  ch: Pick<ClickHouse, "query">,
  rows: readonly T[],
): Promise<DedupResult<T>> {
  const unique = uniqueRows(rows.filter((r) => Number.isFinite(rowMs(r))));
  if (unique.length === 0) return { rows: [], duplicates: rows.length };
  const { rows: found } = await ch.query<{ source: string; external_id: string; ts_ms: number | string }>(existingKeysQuery(unique));
  const stored = new Set(found.map((f) => fixKey(f.source, f.external_id, Number(f.ts_ms))));
  const fresh = unique.filter((r) => !stored.has(fixKey(r.source, r.external_id, rowMs(r))));
  return { rows: fresh, duplicates: rows.length - fresh.length };
}
