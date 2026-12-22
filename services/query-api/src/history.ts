/**
 * History queries on TimescaleDB: one asset's track over a time range, and the
 * assets seen inside an area (circle, polygon, H3 cells) during a time range.
 */
import type { Pool } from "@majid/db";
import { splitAntimeridian } from "bayt-al-hikma/geo";
import { circleBBox, polygonGeoJson, type PolygonArea } from "./areas.ts";

export interface AssetRef {
  asset_key: string;
  asset_id: string;
  source: string;
  external_id: string;
  asset_type: string;
  callsign: string | null;
}

export interface TrackFix {
  ts: string;
  lat: number;
  lon: number;
  speed_mps: number | null;
  heading_deg: number | null;
  altitude_m: number | null;
  h3_cell: string | null;
}

export interface TrackQuery {
  /** `source:external_id` or the database id (UUID). */
  asset: string;
  from: Date;
  to: Date;
  limit: number;
  order: "asc" | "desc";
}

/** An asset seen in the area: its last fix there in the window, and how many it had. */
export interface AreaHit extends AssetRef, TrackFix {
  fixes_in_area: number;
  distance_m?: number;
}

export type HistoryArea =
  | { kind: "circle"; lon: number; lat: number; radiusM: number }
  | { kind: "polygon"; polygon: PolygonArea }
  | { kind: "cells"; cells: string[] };

export interface AreaQuery {
  area: HistoryArea;
  from: Date;
  to: Date;
  sources: string[] | null;
  limit: number;
}

export interface HistoryStore {
  track(q: TrackQuery): Promise<{ asset: AssetRef; fixes: TrackFix[] } | null>;
  inArea(q: AreaQuery): Promise<AreaHit[]>;
  ping(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Splits `source:external_id` at the first colon; source names have none. */
export function parseAssetRef(raw: string): { id: string } | { source: string; externalId: string } | null {
  if (UUID.test(raw)) return { id: raw.toLowerCase() };
  const i = raw.indexOf(":");
  if (i <= 0 || i === raw.length - 1) return null;
  return { source: raw.slice(0, i), externalId: raw.slice(i + 1) };
}

const ASSET_COLUMNS = `a.source || ':' || a.external_id AS asset_key, a.id AS asset_id, a.source, a.external_id, a.asset_type, a.callsign`;

export function buildTrackSql(assetId: string, q: TrackQuery): { text: string; values: unknown[] } {
  return {
    text: `
SELECT t.ts, ST_Y(t.geom) AS lat, ST_X(t.geom) AS lon, t.speed_mps, t.heading_deg, t.altitude_m, t.h3_cell::text AS h3_cell
FROM telemetry t
WHERE t.asset_id = $1 AND t.ts >= $2 AND t.ts < $3
ORDER BY t.ts ${q.order === "asc" ? "ASC" : "DESC"}
LIMIT $4`,
    values: [assetId, q.from, q.to, q.limit],
  };
}

/**
 * The area test for `telemetry t`, plus a distance column for circles. Circles use
 * an envelope first (the GiST index) and then ST_DWithin on the geography for metres.
 * A polygon across the antimeridian arrives in longitudes 0..360 and is cut at 180°
 * with ST_WrapX.
 */
export function areaPredicate(area: HistoryArea, values: unknown[]): { where: string; distance: string | null } {
  const param = (v: unknown) => {
    values.push(v);
    return `$${values.length}`;
  };
  switch (area.kind) {
    case "circle": {
      const boxes = splitAntimeridian(circleBBox(area.lon, area.lat, area.radiusM)).map(
        (b) => `t.geom && ST_MakeEnvelope(${param(b.minLon)}, ${param(b.minLat)}, ${param(b.maxLon)}, ${param(b.maxLat)}, 4326)`,
      );
      const point = `ST_SetSRID(ST_MakePoint(${param(area.lon)}, ${param(area.lat)}), 4326)::geography`;
      const radius = param(area.radiusM);
      const envelope = boxes.length === 1 ? boxes[0]! : `(${boxes.join(" OR ")})`;
      return {
        where: `${envelope} AND ST_DWithin(t.geom::geography, ${point}, ${radius})`,
        distance: `ST_Distance(h.geom::geography, ${point})`,
      };
    }
    case "polygon": {
      let shape = `ST_SetSRID(ST_GeomFromGeoJSON(${param(polygonGeoJson(area.polygon))}), 4326)`;
      if (area.polygon.crossesAntimeridian) shape = `ST_WrapX(${shape}, 180, -360)`;
      return { where: `ST_Intersects(t.geom, ${shape})`, distance: null };
    }
    case "cells":
      return { where: `t.h3_cell = ANY(${param(area.cells)}::bigint[])`, distance: null };
  }
}

export function buildAreaSql(q: AreaQuery): { text: string; values: unknown[] } {
  const values: unknown[] = [q.from, q.to];
  const { where, distance } = areaPredicate(q.area, values);
  const conditions = ["t.ts >= $1", "t.ts < $2", where];
  if (q.sources) {
    values.push(q.sources);
    conditions.push(`t.source = ANY($${values.length}::text[])`);
  }
  values.push(q.limit);
  const text = `
WITH hits AS MATERIALIZED (
  SELECT t.asset_id, t.ts, t.geom, t.speed_mps, t.heading_deg, t.altitude_m, t.h3_cell
  FROM telemetry t
  WHERE ${conditions.join("\n    AND ")}
), last AS (
  SELECT DISTINCT ON (asset_id) *, count(*) OVER (PARTITION BY asset_id) AS fixes_in_area
  FROM hits
  ORDER BY asset_id, ts DESC
)
SELECT ${ASSET_COLUMNS}, h.ts, ST_Y(h.geom) AS lat, ST_X(h.geom) AS lon, h.speed_mps, h.heading_deg, h.altitude_m,
       h.h3_cell::text AS h3_cell, h.fixes_in_area::int AS fixes_in_area${distance ? `, ${distance} AS distance_m` : ""}
FROM last h
JOIN assets a ON a.id = h.asset_id
ORDER BY ${distance ? "distance_m ASC, h.ts DESC" : "h.ts DESC"}
LIMIT $${values.length}`;
  return { text, values };
}

interface TrackRow extends Omit<TrackFix, "ts"> {
  ts: Date;
}
interface AreaRow extends Omit<AreaHit, "ts"> {
  ts: Date;
}

export class PgHistoryStore implements HistoryStore {
  constructor(private readonly pool: Pool) {}

  async track(q: TrackQuery): Promise<{ asset: AssetRef; fixes: TrackFix[] } | null> {
    const ref = parseAssetRef(q.asset);
    if (!ref) return null;
    const found =
      "id" in ref
        ? await this.pool.query<AssetRef>(`SELECT ${ASSET_COLUMNS} FROM assets a WHERE a.id = $1`, [ref.id])
        : await this.pool.query<AssetRef>(`SELECT ${ASSET_COLUMNS} FROM assets a WHERE a.source = $1 AND a.external_id = $2`, [
            ref.source,
            ref.externalId,
          ]);
    const asset = found.rows[0];
    if (!asset) return null;
    const { text, values } = buildTrackSql(asset.asset_id, q);
    const r = await this.pool.query<TrackRow>(text, values);
    return { asset, fixes: r.rows.map((row) => ({ ...row, ts: row.ts.toISOString() })) };
  }

  async inArea(q: AreaQuery): Promise<AreaHit[]> {
    const { text, values } = buildAreaSql(q);
    const r = await this.pool.query<AreaRow>(text, values);
    return r.rows.map((row) => {
      const hit: AreaHit = { ...row, ts: row.ts.toISOString() };
      if (hit.distance_m === undefined) delete hit.distance_m;
      return hit;
    });
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }
}
