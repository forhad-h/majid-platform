import type { Pool } from "@majid/db";
import { splitAntimeridian, type BBox } from "@majid/geo";
import type { PositionCache, PositionFix } from "@majid/positions";

/**
 * One asset's most recent fix, as the map draws it. `asset_key` (`source:external_id`)
 * identifies the asset on every path; `asset_id` is the database id, known only to
 * the Postgres store (see ADR 0003).
 */
export type AssetPosition = PositionFix;

export interface LatestQuery {
  bbox: BBox | null;
  /** Only fixes newer than this many seconds. */
  maxAgeSeconds: number;
  sources: string[] | null;
  limit: number;
}

export interface LatestPositionStore {
  latest(q: LatestQuery): Promise<AssetPosition[]>;
  ping(): Promise<void>;
}

interface Row {
  asset_key: string;
  asset_id: string;
  source: string;
  external_id: string;
  asset_type: string;
  callsign: string | null;
  ts: Date;
  lat: number;
  lon: number;
  speed_mps: number | null;
  heading_deg: number | null;
  altitude_m: number | null;
  h3_cell: string | null;
}

/**
 * Builds the latest-position query against the `asset_latest_position` view.
 * The view already limits telemetry to the last hour. Since plan 03 the API reads
 * the Redis cache by default; this store stays for POSITION_STORE=postgres.
 */
export function buildLatestSql(q: LatestQuery): { text: string; values: unknown[] } {
  const values: unknown[] = [q.maxAgeSeconds];
  const where = ["ts > now() - make_interval(secs => $1)"];
  if (q.bbox) {
    const boxes = splitAntimeridian(q.bbox).map((b) => {
      values.push(b.minLon, b.minLat, b.maxLon, b.maxLat);
      const n = values.length;
      return `geom && ST_MakeEnvelope($${n - 3}, $${n - 2}, $${n - 1}, $${n}, 4326)`;
    });
    where.push(boxes.length === 1 ? boxes[0]! : `(${boxes.join(" OR ")})`);
  }
  if (q.sources) {
    values.push(q.sources);
    where.push(`source = ANY($${values.length}::text[])`);
  }
  values.push(q.limit);
  const text = `
SELECT source || ':' || external_id AS asset_key, asset_id, source, external_id, asset_type, callsign, ts,
       ST_Y(geom) AS lat, ST_X(geom) AS lon,
       speed_mps, heading_deg, altitude_m, h3_cell::text AS h3_cell
FROM asset_latest_position
WHERE ${where.join("\n  AND ")}
ORDER BY ts DESC
LIMIT $${values.length}`;
  return { text, values };
}

export class PgLatestPositionStore implements LatestPositionStore {
  constructor(private readonly pool: Pool) {}

  async latest(q: LatestQuery): Promise<AssetPosition[]> {
    const { text, values } = buildLatestSql(q);
    const r = await this.pool.query<Row>(text, values);
    return r.rows.map((row) => ({ ...row, ts: row.ts.toISOString() }));
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }
}

/** Reads the Redis current-position cache kept by services/position-cache. */
export class RedisLatestPositionStore implements LatestPositionStore {
  constructor(private readonly cache: PositionCache) {}

  latest(q: LatestQuery): Promise<AssetPosition[]> {
    return this.cache.search(q);
  }

  ping(): Promise<void> {
    return this.cache.ping();
  }
}
