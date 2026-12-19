/**
 * Query areas for the geospatial endpoints: a circle, a GeoJSON polygon and an H3
 * k-ring. Each gives a box that covers it (for the Redis GEO search and the
 * PostGIS index) and an exact test for a point.
 *
 * Kept inside the query API on purpose: the polygon and H3 helpers here are
 * candidates for the shared package across the platforms (see ADR 0004), and stay
 * small until that package exists.
 */
import { cellToBoundary, cellToLatLng, getResolution, gridDisk, isValidCell, latLngToCell } from "h3-js";
import type { BBox } from "@majid/geo";

/** Metres per degree of latitude on the sphere haversineM uses. */
const M_PER_DEG_LAT = (6_371_008.8 * Math.PI) / 180;

/**
 * A box that holds every point within radiusM of (lon, lat). Crosses the
 * antimeridian (minLon > maxLon) when the circle does, and spans every longitude
 * when it reaches a pole.
 */
export function circleBBox(lon: number, lat: number, radiusM: number): BBox {
  // Padded a little: the box only has to hold the circle; exact tests come after.
  radiusM = radiusM * 1.005 + 10;
  const dLat = radiusM / M_PER_DEG_LAT;
  const minLat = lat - dLat;
  const maxLat = lat + dLat;
  if (minLat <= -90 || maxLat >= 90) {
    return { minLon: -180, minLat: Math.max(-90, minLat), maxLon: 180, maxLat: Math.min(90, maxLat) };
  }
  // The widest point of the circle in longitude is nearer the pole than its centre.
  const widestLat = Math.max(Math.abs(minLat), Math.abs(maxLat));
  const dLon = radiusM / (M_PER_DEG_LAT * Math.cos((widestLat * Math.PI) / 180));
  if (dLon >= 180) return { minLon: -180, minLat, maxLon: 180, maxLat };
  return { minLon: wrapLon(lon - dLon), minLat, maxLon: wrapLon(lon + dLon), maxLat };
}

const wrapLon = (x: number) => (x > 180 ? x - 360 : x < -180 ? x + 360 : x);

// ---------------------------------------------------------------------------
// Polygons

export type Position = [number, number];

/** A validated polygon: rings of [lon, lat], first ring the outer edge, the rest holes. */
export interface PolygonArea {
  rings: Position[][];
  /**
   * True when an edge crosses the antimeridian (spans more than 180° of longitude).
   * Such a polygon is read with longitudes shifted to 0..360.
   */
  crossesAntimeridian: boolean;
  bbox: BBox;
}

export const MAX_POLYGON_VERTICES = 2000;

export type PolygonResult = { ok: true; area: PolygonArea } | { ok: false; error: string };

/** Parses a GeoJSON Polygon geometry, or a Feature holding one. */
export function parsePolygon(input: unknown): PolygonResult {
  const g = isObject(input) && input.type === "Feature" ? input.geometry : input;
  if (!isObject(g) || g.type !== "Polygon" || !Array.isArray(g.coordinates)) {
    return { ok: false, error: "polygon must be a GeoJSON Polygon (or a Feature with one)" };
  }
  const rings: Position[][] = [];
  let vertices = 0;
  for (const raw of g.coordinates as unknown[]) {
    if (!Array.isArray(raw) || raw.length < 4) return { ok: false, error: "each ring needs at least 4 positions" };
    const ring: Position[] = [];
    for (const p of raw as unknown[]) {
      if (!Array.isArray(p) || p.length < 2 || typeof p[0] !== "number" || typeof p[1] !== "number") {
        return { ok: false, error: "positions must be [lon, lat] numbers" };
      }
      const [lon, lat] = p as number[] as [number, number];
      if (!Number.isFinite(lon) || !Number.isFinite(lat) || lon < -180 || lon > 180 || lat < -90 || lat > 90) {
        return { ok: false, error: "positions must lie within lon -180..180 and lat -90..90" };
      }
      ring.push([lon, lat]);
    }
    const first = ring[0]!;
    const last = ring[ring.length - 1]!;
    if (first[0] !== last[0] || first[1] !== last[1]) return { ok: false, error: "each ring must end at its first position" };
    vertices += ring.length;
    rings.push(ring);
  }
  if (rings.length === 0) return { ok: false, error: "polygon has no rings" };
  if (vertices > MAX_POLYGON_VERTICES) return { ok: false, error: `polygon has more than ${MAX_POLYGON_VERTICES} positions` };

  const crossesAntimeridian = rings.some((r) => r.some((p, i) => i > 0 && Math.abs(p[0] - r[i - 1]![0]) > 180));
  const shifted = crossesAntimeridian ? rings.map((r) => r.map(([x, y]): Position => [x < 0 ? x + 360 : x, y])) : rings;
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const [x, y] of shifted[0]!) {
    minLon = Math.min(minLon, x);
    maxLon = Math.max(maxLon, x);
    minLat = Math.min(minLat, y);
    maxLat = Math.max(maxLat, y);
  }
  const bbox = { minLon: wrapLon(minLon), minLat, maxLon: wrapLon(maxLon), maxLat };
  return { ok: true, area: { rings: shifted, crossesAntimeridian, bbox } };
}

/** Even-odd point-in-polygon test, holes included. Points on an edge may go either way. */
export function polygonContains(area: PolygonArea, lon: number, lat: number): boolean {
  const x = area.crossesAntimeridian && lon < 0 ? lon + 360 : lon;
  let inside = false;
  for (const ring of area.rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i]!;
      const [xj, yj] = ring[j]!;
      if (yi > lat !== yj > lat && x < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** The polygon as GeoJSON for PostGIS, in the longitudes it was read in. */
export function polygonGeoJson(area: PolygonArea): string {
  return JSON.stringify({ type: "Polygon", coordinates: area.rings });
}

// ---------------------------------------------------------------------------
// H3 k-rings

export interface H3Area {
  /** The centre cell, hex. */
  cell: string;
  resolution: number;
  k: number;
  /** Every cell within k steps of the centre, hex. */
  cells: Set<string>;
  bbox: BBox;
}

/** Up to 50 rings: 7,651 cells. */
export const MAX_K = 50;

export type H3Result = { ok: true; area: H3Area } | { ok: false; error: string };

/** Accepts a cell as 15-digit hex (h3-js) or as the BIGINT decimal in `telemetry.h3_cell`. */
export function parseCell(raw: string): string | null {
  let hex = raw.trim().toLowerCase();
  if (/^\d{16,20}$/.test(hex)) hex = BigInt(hex).toString(16);
  return /^[0-9a-f]{15,16}$/.test(hex) && isValidCell(hex) ? hex : null;
}

export function h3Area(rawCell: string, k: number): H3Result {
  const cell = parseCell(rawCell);
  if (!cell) return { ok: false, error: "cell must be a valid H3 index (hex, or the decimal BIGINT form)" };
  if (!Number.isInteger(k) || k < 0 || k > MAX_K) return { ok: false, error: `k must be an integer from 0 to ${MAX_K}` };
  const cells = new Set(gridDisk(cell, k));
  // The box of the whole disk: the centre cell's centre widened by the boundary of
  // every cell. Longitudes are measured from the centre so the box can cross 180°.
  const [cLat, cLon] = cellToLatLng(cell);
  let minDLon = 0, maxDLon = 0, minLat = cLat, maxLat = cLat;
  for (const c of cells) {
    for (const [lat, lon] of cellToBoundary(c)) {
      let d = lon - cLon;
      if (d > 180) d -= 360;
      if (d < -180) d += 360;
      minDLon = Math.min(minDLon, d);
      maxDLon = Math.max(maxDLon, d);
      minLat = Math.min(minLat, lat);
      maxLat = Math.max(maxLat, lat);
    }
  }
  const pole = maxLat > 89 || minLat < -89 || maxDLon - minDLon >= 360;
  const bbox: BBox = pole
    ? { minLon: -180, minLat, maxLon: 180, maxLat }
    : { minLon: wrapLon(cLon + minDLon), minLat, maxLon: wrapLon(cLon + maxDLon), maxLat };
  return { ok: true, area: { cell, resolution: getResolution(cell), k, cells, bbox } };
}

export function h3Contains(area: H3Area, lon: number, lat: number): boolean {
  return area.cells.has(latLngToCell(lat, lon, area.resolution));
}

/** The k-ring's cells as BIGINT decimals, the form stored in `telemetry.h3_cell`. */
export function cellsAsBigInt(cells: Iterable<string>): string[] {
  return [...cells].map((c) => BigInt(`0x${c}`).toString());
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
