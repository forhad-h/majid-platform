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

/** True when the point lies in the box (edges included), honouring a box across 180°. */
export function bboxContains(b: BBox, lon: number, lat: number): boolean {
  if (lat < b.minLat || lat > b.maxLat) return false;
  return b.minLon <= b.maxLon ? lon >= b.minLon && lon <= b.maxLon : lon >= b.minLon || lon <= b.maxLon;
}

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversineM(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * A circle that holds the whole box (one side of the antimeridian), for radius
 * searches such as Redis GEOSEARCH. Points along every edge are measured, since on
 * a sphere the farthest point from the centre is not always a corner. The radius is
 * padded a little; callers filter the results by the exact box afterwards.
 */
export function enclosingCircle(b: BBox): { lon: number; lat: number; radiusM: number } {
  if (b.minLon > b.maxLon) throw new RangeError("split a box across the antimeridian first");
  const lon = (b.minLon + b.maxLon) / 2;
  const lat = (b.minLat + b.maxLat) / 2;
  let r = 0;
  const steps = 8;
  for (let i = 0; i <= steps; i++) {
    const x = b.minLon + ((b.maxLon - b.minLon) * i) / steps;
    const y = b.minLat + ((b.maxLat - b.minLat) * i) / steps;
    r = Math.max(
      r,
      haversineM(lon, lat, x, b.minLat),
      haversineM(lon, lat, x, b.maxLat),
      haversineM(lon, lat, b.minLon, y),
      haversineM(lon, lat, b.maxLon, y),
    );
  }
  return { lon, lat, radiusM: r * 1.01 + 1000 };
}
