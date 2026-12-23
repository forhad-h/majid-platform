import type { TelemetryEvent } from "@majid/contracts";
import { latLngToCellBigInt } from "bayt-al-hikma/h3";

/** A `telemetry` row in ClickHouse. */
export interface TelemetryRow {
  ts: string;
  source: string;
  external_id: string;
  asset_type: string;
  callsign: string | null;
  lat: number;
  lon: number;
  speed_mps: number | null;
  heading_deg: number | null;
  altitude_m: number | null;
  h3_cell: string;
  event_id: string;
}

export function toRow(e: TelemetryEvent, h3Resolution: number): TelemetryRow {
  return {
    ts: e.ts,
    source: e.source,
    external_id: e.external_id,
    asset_type: e.asset_type,
    callsign: e.callsign ?? null,
    lat: e.lat,
    lon: e.lon,
    speed_mps: e.speed_mps ?? null,
    heading_deg: e.heading_deg ?? null,
    altitude_m: e.altitude_m ?? null,
    // As text: a UInt64 doesn't fit a JSON number.
    h3_cell: latLngToCellBigInt(e.lat, e.lon, h3Resolution).toString(),
    event_id: e.event_id,
  };
}
