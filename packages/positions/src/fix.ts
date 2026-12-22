import { assetKey, type TelemetryEvent } from "@majid/contracts";
import { latLngToCellBigInt } from "bayt-al-hikma/h3";

/**
 * One asset's current position as the live path carries it: in the Redis cache, on
 * the update channel, over the WebSocket and in the query API.
 *
 * The live path identifies an asset by `asset_key` (`source:external_id`, the Kafka
 * key). It reads `telemetry.raw` directly, ahead of the database write, so it does
 * not know the database's `assets.id`; `asset_id` is set only by the Postgres store.
 */
export interface PositionFix {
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
  /** H3 cell in BIGINT decimal form, as `telemetry.h3_cell::text`. */
  h3_cell: string | null;
}

export function fixFromEvent(e: TelemetryEvent, h3Resolution: number): PositionFix {
  return {
    asset_key: assetKey(e),
    asset_id: null,
    source: e.source,
    external_id: e.external_id,
    asset_type: e.asset_type,
    callsign: e.callsign ?? null,
    ts: new Date(e.ts).toISOString(),
    lat: e.lat,
    lon: e.lon,
    speed_mps: e.speed_mps ?? null,
    heading_deg: e.heading_deg ?? null,
    altitude_m: e.altitude_m ?? null,
    h3_cell: latLngToCellBigInt(e.lat, e.lon, h3Resolution).toString(),
  };
}

/**
 * Keeps the newest fix per asset from a batch; a batch can hold several fixes of
 * one asset, and only the last one matters to the cache.
 */
export function newestPerAsset(fixes: PositionFix[]): PositionFix[] {
  const out = new Map<string, PositionFix>();
  for (const f of fixes) {
    const prev = out.get(f.asset_key);
    if (!prev || Date.parse(prev.ts) <= Date.parse(f.ts)) out.set(f.asset_key, f);
  }
  return [...out.values()];
}
