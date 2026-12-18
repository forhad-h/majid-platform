import { TELEMETRY_SCHEMA_VERSION, type TelemetryEvent } from "@majid/contracts";

/**
 * One row of `states` from GET /api/states/all, in OpenSky's positional format:
 * https://openskynetwork.github.io/opensky-api/rest.html#response
 */
export type StateVector = [
  icao24: string,
  callsign: string | null,
  origin_country: string,
  time_position: number | null,
  last_contact: number,
  longitude: number | null,
  latitude: number | null,
  baro_altitude: number | null,
  on_ground: boolean,
  velocity: number | null,
  true_track: number | null,
  vertical_rate: number | null,
  sensors: number[] | null,
  geo_altitude: number | null,
  squawk: string | null,
  spi: boolean,
  position_source: number,
  ...rest: unknown[],
];

export interface StatesResponse {
  time: number;
  states: StateVector[] | null;
}

export interface BoundingBox {
  lamin: number;
  lomin: number;
  lamax: number;
  lomax: number;
}

/**
 * Map an OpenSky state vector to a telemetry event. Returns null when the aircraft
 * has no position fix, since a fix without a position can't be stored.
 */
export function mapStateVector(sv: StateVector, source = "opensky"): TelemetryEvent | null {
  const [icao24, callsign, originCountry, timePosition, , lon, lat, baroAlt, , velocity, track, , , geoAlt] = sv;
  if (timePosition == null || lat == null || lon == null) return null;
  const trimmed = callsign?.trim();
  return {
    schema_version: TELEMETRY_SCHEMA_VERSION,
    event_id: `${source}:${icao24}:${timePosition}`,
    source,
    external_id: icao24,
    asset_type: "aircraft",
    callsign: trimmed ? trimmed : null,
    ts: new Date(timePosition * 1000).toISOString(),
    lat,
    lon,
    speed_mps: velocity != null && velocity >= 0 ? velocity : null,
    heading_deg: track != null && track >= 0 && track <= 360 ? track : null,
    altitude_m: geoAlt ?? baroAlt ?? null,
    asset_metadata: { origin_country: originCountry },
  };
}

export function mapStates(resp: StatesResponse, source = "opensky"): TelemetryEvent[] {
  return (resp.states ?? []).flatMap((sv) => {
    const e = mapStateVector(sv, source);
    return e ? [e] : [];
  });
}

export function bboxAreaSqDeg(b: BoundingBox): number {
  return Math.abs(b.lamax - b.lamin) * Math.abs(b.lomax - b.lomin);
}

/**
 * API credits one /states/all request costs, by bounding-box area, per OpenSky's
 * published limits: up to 25 sq deg costs 1, up to 100 costs 2, up to 400 costs 3,
 * anything larger (or no box) costs 4.
 */
export function creditCost(b: BoundingBox | null): number {
  if (!b) return 4;
  const area = bboxAreaSqDeg(b);
  if (area <= 25) return 1;
  if (area <= 100) return 2;
  if (area <= 400) return 3;
  return 4;
}

/** Anonymous state vectors only change every 10 seconds; polling faster is waste. */
export const MIN_ANONYMOUS_RESOLUTION_MS = 10_000;

/**
 * The shortest poll interval that spends at most `dailyCredits` in 24 hours.
 * Anonymous users get 400 credits a day.
 */
export function minPollIntervalMs(costPerRequest: number, dailyCredits: number): number {
  if (dailyCredits <= 0) throw new RangeError("dailyCredits must be positive");
  const requestsPerDay = Math.floor(dailyCredits / costPerRequest);
  if (requestsPerDay < 1) throw new RangeError("daily credits do not cover one request");
  return Math.max(MIN_ANONYMOUS_RESOLUTION_MS, Math.ceil((86_400_000 / requestsPerDay)));
}

export function effectivePollIntervalMs(
  requestedMs: number | null,
  bbox: BoundingBox | null,
  dailyCredits: number,
): number {
  const floor = minPollIntervalMs(creditCost(bbox), dailyCredits);
  return Math.max(requestedMs ?? floor, floor);
}
