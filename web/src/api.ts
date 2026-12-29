/** Client for the query API's `GET /v1/assets/latest` (services/query-api). */

/**
 * One asset's latest fix. `asset_key` (`source:external_id`) identifies it on every
 * path; `asset_id` is the database id and is null when the fix came from the live
 * cache, which reads Kafka ahead of the database.
 */
export interface AssetPosition {
  asset_key: string;
  asset_id: string | null;
  source: string;
  external_id: string;
  asset_type: string;
  callsign: string | null;
  ts: string;
  lat: number;
  lon: number;
  speed_mps: number | null;
  heading_deg: number | null;
  altitude_m: number | null;
  h3_cell: string | null;
}

export interface LatestResponse {
  server_time: string;
  count: number;
  truncated: boolean;
  assets: AssetPosition[];
}

export interface ViewBox {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

export interface LatestParams {
  bbox: ViewBox | null;
  maxAgeSeconds?: number;
  limit?: number;
}

export function latestUrl(base: string, p: LatestParams): string {
  const q = new URLSearchParams();
  if (p.bbox) q.set("bbox", [p.bbox.minLon, p.bbox.minLat, p.bbox.maxLon, p.bbox.maxLat].join(","));
  if (p.maxAgeSeconds !== undefined) q.set("max_age", String(p.maxAgeSeconds));
  if (p.limit !== undefined) q.set("limit", String(p.limit));
  const qs = q.toString();
  return `${base.replace(/\/$/, "")}/v1/assets/latest${qs ? `?${qs}` : ""}`;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function fetchLatest(
  base: string,
  p: LatestParams,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  headers: Record<string, string> = {},
): Promise<LatestResponse> {
  const res = await fetchImpl(latestUrl(base, p), { signal: signal ?? null, headers: { accept: "application/json", ...headers } });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { detail?: string };
      if (body.detail) detail = body.detail;
    } catch {
      // Not JSON (for example the dev proxy's own error page); keep the status.
    }
    throw new ApiError(res.status, detail);
  }
  return (await res.json()) as LatestResponse;
}
