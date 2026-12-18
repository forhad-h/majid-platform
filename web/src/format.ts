export const KNOTS_PER_MPS = 1.943_844;
export const FEET_PER_M = 3.280_84;

export function formatSpeed(mps: number | null): string {
  if (mps == null) return "–";
  return `${Math.round(mps * KNOTS_PER_MPS)} kt`;
}

export function formatAltitude(m: number | null): string {
  if (m == null) return "–";
  return `${Math.round(m * FEET_PER_M).toLocaleString("en-US")} ft`;
}

export function formatHeading(deg: number | null): string {
  if (deg == null) return "–";
  return `${String(Math.round(deg) % 360).padStart(3, "0")}°`;
}

export function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds} s ago`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.floor(m / 60)} h ago`;
}

export function formatCoord(lat: number, lon: number): string {
  const ns = lat >= 0 ? "N" : "S";
  const ew = lon >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(4)}° ${ns}, ${Math.abs(lon).toFixed(4)}° ${ew}`;
}

/** What to call an asset on the map: its callsign, else its external id. */
export function assetLabel(a: { callsign: string | null; external_id: string }): string {
  return a.callsign?.trim() || a.external_id;
}
