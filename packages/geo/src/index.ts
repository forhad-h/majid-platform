import { latLngToCell } from "h3-js";

/** Default resolution for `telemetry.h3_cell`; roughly 0.74 km^2 per cell. */
export const DEFAULT_H3_RESOLUTION = 8;

/**
 * H3 cell for a point, as a signed-64-bit-safe bigint for a Postgres BIGINT column.
 * H3 indexes never set the high bit, so every valid index fits in BIGINT. The value
 * equals `h3_lat_lng_to_cell(...)::bigint` from the h3-pg extension, which keeps the
 * column usable from SQL and shared with al-Idrisi's H3 utilities.
 */
export function h3CellBigInt(lat: number, lon: number, resolution = DEFAULT_H3_RESOLUTION): bigint {
  if (!Number.isInteger(resolution) || resolution < 0 || resolution > 15) {
    throw new RangeError(`H3 resolution must be an integer from 0 to 15, got ${resolution}`);
  }
  return BigInt(`0x${latLngToCell(lat, lon, resolution)}`);
}

/** Inverse of the bigint encoding, for logs and tests. */
export function h3BigIntToHex(cell: bigint): string {
  return cell.toString(16);
}

export * from "./bbox.ts";
