import type { ClickHouse } from "./client.ts";

/**
 * Recomputes the daily and hourly rollups for whole days from the raw table with
 * duplicates merged away (`FINAL`), replacing what the materialized views summed.
 * For days counted before the sink dropped duplicates, or after any repair of the
 * raw table. Rebuild days that are closed: a fix inserted for a day while that day
 * is being rebuilt can be counted twice or not at all.
 */
export interface RebuildOptions {
  /** First day, inclusive, as YYYY-MM-DD (UTC). */
  from: string;
  /** Last day, exclusive (default: today, so only closed days). */
  to?: string;
  /** Only this source (default: all). */
  source?: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export async function rebuildRollups(ch: Pick<ClickHouse, "command" | "query">, opts: RebuildOptions): Promise<{ from: string; to: string; fixes: number }> {
  const to = opts.to ?? new Date().toISOString().slice(0, 10);
  if (!DAY.test(opts.from) || !DAY.test(to) || opts.from >= to) throw new Error(`rebuild needs from < to as YYYY-MM-DD (got ${opts.from} .. ${to})`);
  const params: Record<string, string> = { from: opts.from, to, ...(opts.source ? { source: opts.source } : {}) };
  const bySource = opts.source ? "AND source = {source:String}" : "";
  const rawWhere = `ts >= toDateTime64({from:String}, 3, 'UTC') AND ts < toDateTime64({to:String}, 3, 'UTC') ${bySource}`;

  await ch.command(`ALTER TABLE telemetry_daily DELETE WHERE day >= toDate({from:String}) AND day < toDate({to:String}) ${bySource} SETTINGS mutations_sync = 2`, params);
  await ch.command(`ALTER TABLE telemetry_hourly DELETE WHERE hour >= toDateTime({from:String}, 'UTC') AND hour < toDateTime({to:String}, 'UTC') ${bySource} SETTINGS mutations_sync = 2`, params);
  await ch.command(
    `INSERT INTO telemetry_daily
     SELECT toDate(ts) AS day, source, asset_type, toUInt64(count()) AS fixes,
            uniqState(external_id) AS assets, avgState(speed_mps) AS avg_speed, max(speed_mps) AS max_speed
     FROM telemetry FINAL WHERE ${rawWhere}
     GROUP BY day, source, asset_type`,
    params,
  );
  await ch.command(
    `INSERT INTO telemetry_hourly
     SELECT toStartOfHour(ts) AS hour, source, asset_type, toUInt64(count()) AS fixes,
            uniqState(external_id) AS assets, avgState(speed_mps) AS avg_speed
     FROM telemetry FINAL WHERE ${rawWhere}
     GROUP BY hour, source, asset_type`,
    params,
  );
  const { rows } = await ch.query<{ n: number | string }>(`SELECT count() AS n FROM telemetry FINAL WHERE ${rawWhere}`, params);
  return { from: opts.from, to, fixes: Number(rows[0]?.n ?? 0) };
}
