/**
 * A viewport bounding box in degrees, as `minLon,minLat,maxLon,maxLat` (the GeoJSON
 * and OGC order). When minLon > maxLon the box crosses the antimeridian, which is
 * what a map shows when it is panned across 180°.
 */
export interface BBox {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

export type BBoxResult = { ok: true; bbox: BBox } | { ok: false; error: string };

const NUM = /^-?\d+(\.\d+)?$/;

export function parseBBox(raw: string): BBoxResult {
  const parts = raw.split(",").map((s) => s.trim());
  if (parts.length !== 4 || parts.some((p) => !NUM.test(p))) {
    return { ok: false, error: "bbox must be four numbers: minLon,minLat,maxLon,maxLat" };
  }
  const [minLon, minLat, maxLon, maxLat] = parts.map(Number) as [number, number, number, number];
  if ([minLon, maxLon].some((v) => v < -180 || v > 180)) {
    return { ok: false, error: "bbox longitudes must be within -180..180" };
  }
  if ([minLat, maxLat].some((v) => v < -90 || v > 90)) {
    return { ok: false, error: "bbox latitudes must be within -90..90" };
  }
  if (minLat > maxLat) return { ok: false, error: "bbox minLat must not be greater than maxLat" };
  return { ok: true, bbox: { minLon, minLat, maxLon, maxLat } };
}

/** Splits a box that crosses the antimeridian into the two boxes on either side. */
export function splitAntimeridian(b: BBox): BBox[] {
  if (b.minLon <= b.maxLon) return [b];
  return [
    { minLon: b.minLon, minLat: b.minLat, maxLon: 180, maxLat: b.maxLat },
    { minLon: -180, minLat: b.minLat, maxLon: b.maxLon, maxLat: b.maxLat },
  ];
}
