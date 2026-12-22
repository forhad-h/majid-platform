/**
 * The telemetry event on `telemetry.raw`. The contract itself lives in the shared
 * package (bayt-al-hikma/contracts): position event v1 (JSON, the envelope Ibn
 * Majid has used since plan 01) and v2 (the same fields in Protobuf, plan 05).
 * This module keeps Ibn Majid's names for it and the Kafka-side helpers. Topic
 * names stay local (topics.ts).
 *
 * On the topic, v2 messages are framed in the schema registry wire format (magic
 * byte 0, schema id, message index); v1 messages are plain JSON and start with
 * `{`. Readers accept both, so producers can switch one at a time.
 */
import {
  assetKey,
  decodePositionEvent,
  encodePositionEvent,
  parsePositionEvent,
  decodePositionEventV2,
  encodePositionEventV2,
  POSITION_EVENT_SCHEMA_VERSION,
  POSITION_EVENT_V2_PROTO,
  type PositionEvent,
  type PositionEventResult,
} from "bayt-al-hikma/contracts";
import { frameProtobuf, isFramed, unframeProtobuf } from "bayt-al-hikma/schema-registry";

export { ASSET_TYPES, type AssetType } from "bayt-al-hikma/contracts";
export { assetKey };

export const TELEMETRY_SCHEMA_VERSION = POSITION_EVENT_SCHEMA_VERSION;
export type TelemetryEvent = PositionEvent;
export type ParseResult = PositionEventResult;

/** Validates an unknown value (a request body, a decoded payload) as a telemetry event. */
export const parseTelemetryEvent: (value: unknown) => ParseResult = parsePositionEvent;

/** The `.proto` text of the v2 telemetry event, registered as `telemetry.raw-value`. */
export const TELEMETRY_PROTO = POSITION_EVENT_V2_PROTO;

/** How a Kafka value was encoded. */
export type TelemetryEncoding = "protobuf" | "json";

/** Turns a telemetry event into a Kafka value. */
export type TelemetryEncoder = (e: TelemetryEvent) => Buffer;

/**
 * Decodes a raw Kafka value: a registry-framed v2 Protobuf message, or v1 UTF-8
 * JSON. The schema id in the frame isn't looked up: every version registered
 * under `telemetry.raw-value` is backward compatible with the decoder's schema.
 */
export function decodeTelemetryMessage(value: Buffer | Uint8Array | null): ParseResult {
  if (!isFramed(value)) return decodePositionEvent(value);
  let payload: Uint8Array;
  try {
    const frame = unframeProtobuf(value);
    if (frame.messageIndexes.length !== 1 || frame.messageIndexes[0] !== 0) {
      return { ok: false, error: `(root): unexpected Protobuf message index ${frame.messageIndexes.join(".")}` };
    }
    payload = frame.payload;
  } catch (error) {
    return { ok: false, error: `(root): bad registry frame: ${(error as Error).message}` };
  }
  return decodePositionEventV2(payload);
}

/** v1: UTF-8 JSON. */
export function encodeTelemetryMessage(e: TelemetryEvent): Buffer {
  return Buffer.from(encodePositionEvent(e));
}

/** v2: Protobuf, framed with the schema id that `telemetry.raw-value` returned. */
export function encodeTelemetryMessageV2(e: TelemetryEvent, schemaId: number): Buffer {
  return Buffer.from(frameProtobuf(schemaId, encodePositionEventV2(e)));
}

/** The encoder producers use for a given encoding (and, for Protobuf, schema id). */
export function telemetryEncoder(encoding: "json"): TelemetryEncoder;
export function telemetryEncoder(encoding: TelemetryEncoding, schemaId: number): TelemetryEncoder;
export function telemetryEncoder(encoding: TelemetryEncoding, schemaId?: number): TelemetryEncoder {
  if (encoding === "json") return encodeTelemetryMessage;
  if (schemaId === undefined) throw new Error("a Protobuf encoder needs the registered schema id");
  return (e) => encodeTelemetryMessageV2(e, schemaId);
}

/**
 * H3 resolution stored in `telemetry.h3_cell` unless H3_RESOLUTION says otherwise.
 * The shared package defaults to 7; Ibn Majid stores 8 (about 0.74 km² per cell).
 */
export const DEFAULT_H3_RESOLUTION = 8;
