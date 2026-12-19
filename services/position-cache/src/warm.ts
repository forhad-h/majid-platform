import type { Pool } from "@majid/db";
import type { PositionCache, PositionFix } from "@majid/positions";

interface Row extends Omit<PositionFix, "ts" | "asset_id"> {
  ts: Date;
}

/**
 * Fills an empty cache from TimescaleDB's latest positions, so a Redis restart
 * doesn't leave the map sparse until every source has reported again (OpenSky polls
 * every few minutes). Fixes go through the same newer-wins apply as live ones, so
 * running this beside the Kafka consumer is safe. Nothing is published: open maps
 * get the warmed assets on their next snapshot.
 */
export async function warmFromDatabase(pool: Pool, cache: PositionCache, retentionSeconds: number, batch = 5000): Promise<number> {
  const r = await pool.query<Row>(
    `SELECT source || ':' || external_id AS asset_key, source, external_id, asset_type, callsign, ts,
            ST_Y(geom) AS lat, ST_X(geom) AS lon, speed_mps, heading_deg, altitude_m, h3_cell::text AS h3_cell
     FROM asset_latest_position
     WHERE ts > now() - make_interval(secs => $1)`,
    [retentionSeconds],
  );
  // asset_id stays null, as on every live fix (ADR 0003).
  const fixes: PositionFix[] = r.rows.map((row) => ({ ...row, asset_id: null, ts: row.ts.toISOString() }));
  let applied = 0;
  for (let i = 0; i < fixes.length; i += batch) applied += (await cache.apply(fixes.slice(i, i + batch))).length;
  return applied;
}
