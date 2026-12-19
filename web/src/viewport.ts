import type { ViewBox } from "./api.ts";

export interface Bounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** Wraps a longitude into -180..180. */
export function wrapLon(lon: number): number {
  const w = ((((lon + 180) % 360) + 360) % 360) - 180;
  return w === -180 && lon > 0 ? 180 : w;
}

const round = (v: number, step: number, dir: "down" | "up") =>
  (dir === "down" ? Math.floor(v / step) : Math.ceil(v / step)) * step;

/**
 * Turns the map's visible bounds into the box the API is asked for. The box is
 * padded so aircraft just outside the edge are already loaded when the map pans,
 * and snapped outward to a grid so small pans keep the same query (and cache key).
 * Returns null when the view spans the whole world. A view panned across 180°
 * gives minLon > maxLon, which the API reads as crossing the antimeridian.
 */
export function viewBoxFromBounds(b: Bounds, pad = 0.15, step = 0.25): ViewBox | null {
  const w = b.east - b.west;
  const h = b.north - b.south;
  const west = b.west - w * pad;
  const east = b.east + w * pad;
  if (east - west >= 360) return null;
  const minLat = Math.max(-90, round(b.south - h * pad, step, "down"));
  const maxLat = Math.min(90, round(b.north + h * pad, step, "up"));
  const minLon = wrapLon(round(west, step, "down"));
  const maxLon = wrapLon(round(east, step, "up"));
  const fix = (v: number) => Number(v.toFixed(4));
  return { minLon: fix(minLon), minLat: fix(minLat), maxLon: fix(maxLon), maxLat: fix(maxLat) };
}

export function viewBoxKey(v: ViewBox | null): string {
  return v ? `${v.minLon},${v.minLat},${v.maxLon},${v.maxLat}` : "world";
}

/** True when the point is in the box, honouring a box across 180°. */
export function viewBoxContains(v: ViewBox, lon: number, lat: number): boolean {
  if (lat < v.minLat || lat > v.maxLat) return false;
  return v.minLon <= v.maxLon ? lon >= v.minLon && lon <= v.maxLon : lon >= v.minLon || lon <= v.maxLon;
}
