/**
 * Telemetry event v1 on `telemetry.raw`. The contract itself lives in the shared
 * package (bayt-al-hikma/contracts, the position event v1, the same envelope Ibn
 * Majid has used since plan 01); this module keeps Ibn Majid's names for it and the
 * Kafka-side helpers. Topic names stay local (topics.ts).
 */
import {
  assetKey,
  decodePositionEvent,
  encodePositionEvent,
  parsePositionEvent,
  POSITION_EVENT_SCHEMA_VERSION,
  type PositionEvent,
  type PositionEventResult,
} from "bayt-al-hikma/contracts";

export { ASSET_TYPES, type AssetType } from "bayt-al-hikma/contracts";
export { assetKey };

export const TELEMETRY_SCHEMA_VERSION = POSITION_EVENT_SCHEMA_VERSION;
export type TelemetryEvent = PositionEvent;
export type ParseResult = PositionEventResult;

/** Validates an unknown value (a request body, a decoded payload) as a telemetry event. */
export const parseTelemetryEvent: (value: unknown) => ParseResult = parsePositionEvent;

/** Decodes a raw Kafka value (UTF-8 JSON). */
export function decodeTelemetryMessage(value: Buffer | Uint8Array | null): ParseResult {
  return decodePositionEvent(value);
}

export function encodeTelemetryMessage(e: TelemetryEvent): Buffer {
  return Buffer.from(encodePositionEvent(e));
}

/**
 * H3 resolution stored in `telemetry.h3_cell` unless H3_RESOLUTION says otherwise.
 * The shared package defaults to 7; Ibn Majid stores 8 (about 0.74 km² per cell).
 */
export const DEFAULT_H3_RESOLUTION = 8;
