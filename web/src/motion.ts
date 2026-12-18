import type { AssetPosition } from "./api.ts";

const EARTH_M_PER_DEG = 111_320;

/** How far ahead of its last fix an asset is drawn, at most. */
export const MAX_EXTRAPOLATION_SECONDS = 30;

/**
 * Where to draw an asset now: its last fix moved along its heading at its speed
 * for the time since that fix (dead reckoning), capped so a stale asset stops
 * rather than flying on. Assets without speed or heading stay at their fix.
 * `skewMs` is the server clock minus the browser clock, so a wrong local clock
 * doesn't push aircraft forward or hold them back.
 */
export function drawPosition(
  a: Pick<AssetPosition, "lat" | "lon" | "ts" | "speed_mps" | "heading_deg">,
  nowMs: number,
  skewMs = 0,
  maxSeconds = MAX_EXTRAPOLATION_SECONDS,
): [lon: number, lat: number] {
  if (a.speed_mps == null || a.heading_deg == null || a.speed_mps <= 0) return [a.lon, a.lat];
  const dt = Math.min(Math.max(0, (nowMs + skewMs - Date.parse(a.ts)) / 1000), maxSeconds);
  if (!Number.isFinite(dt) || dt === 0) return [a.lon, a.lat];
  const d = a.speed_mps * dt;
  const rad = (a.heading_deg * Math.PI) / 180;
  const lat = Math.max(-85, Math.min(85, a.lat + (d * Math.cos(rad)) / EARTH_M_PER_DEG));
  let lon = a.lon + (d * Math.sin(rad)) / (EARTH_M_PER_DEG * Math.cos((a.lat * Math.PI) / 180));
  lon = ((((lon + 180) % 360) + 360) % 360) - 180;
  return [lon, lat];
}

/** Seconds since the asset's last fix, by the server's clock. */
export function ageSeconds(ts: string, nowMs: number, skewMs = 0): number {
  return Math.max(0, Math.round((nowMs + skewMs - Date.parse(ts)) / 1000));
}

/** Server clock minus browser clock, from a response's server_time. */
export function clockSkewMs(serverTime: string, receivedAtMs: number): number {
  const s = Date.parse(serverTime);
  return Number.isFinite(s) ? s - receivedAtMs : 0;
}
