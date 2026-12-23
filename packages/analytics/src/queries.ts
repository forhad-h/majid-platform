import type { ClickHouse, QueryResult } from "./client.ts";

export interface DailyRow {
  day: string;
  source: string;
  asset_type: string;
  fixes: number;
  assets: number;
  avg_speed_mps: number | null;
  max_speed_mps: number | null;
}

/** Per day, source and asset type over the last `days` days, from the daily rollup. */
export function dailySummary(ch: ClickHouse, days: number, source?: string): Promise<QueryResult<DailyRow>> {
  return ch.query<DailyRow>(
    `SELECT day, source, asset_type,
            sum(fixes) AS fixes, uniqMerge(assets) AS assets,
            avgMerge(avg_speed) AS avg_speed_mps, max(max_speed) AS max_speed_mps
     FROM telemetry_daily
     WHERE day >= today() - {days:UInt16} ${source ? "AND source = {source:String}" : ""}
     GROUP BY day, source, asset_type
     ORDER BY day, source, asset_type`,
    source ? { days, source } : { days },
  );
}

export interface HourlyRow {
  hour: string;
  fixes: number;
  assets: number;
  avg_speed_mps: number | null;
}

/** Per hour over the last `days` days for one source, from the hourly rollup. */
export function hourlyActivity(ch: ClickHouse, days: number, source: string): Promise<QueryResult<HourlyRow>> {
  return ch.query<HourlyRow>(
    `SELECT hour, sum(fixes) AS fixes, uniqMerge(assets) AS assets, avgMerge(avg_speed) AS avg_speed_mps
     FROM telemetry_hourly
     WHERE source = {source:String} AND hour >= toStartOfHour(now() - toIntervalDay({days:UInt16}))
     GROUP BY hour ORDER BY hour`,
    { days, source },
  );
}

/** The same per-hour view computed from the raw fixes (ad hoc queries read this table). */
export function hourlyActivityRaw(ch: ClickHouse, days: number, source: string): Promise<QueryResult<HourlyRow>> {
  return ch.query<HourlyRow>(
    `SELECT toString(toStartOfHour(ts)) AS hour, count() AS fixes, uniq(external_id) AS assets, avg(speed_mps) AS avg_speed_mps
     FROM telemetry
     WHERE source = {source:String} AND ts >= toStartOfHour(now() - toIntervalDay({days:UInt16}))
     GROUP BY hour ORDER BY hour`,
    { days, source },
  );
}
