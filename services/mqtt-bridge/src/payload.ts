import { parseTelemetryEvent, type TelemetryEvent } from "@majid/contracts";

/** MQTT topic filter the bridge reads: one topic per vehicle, `fleet/<vehicle-id>/telemetry`. */
export const FLEET_TOPIC_FILTER = "fleet/+/telemetry";

const VEHICLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The vehicle id in a fleet topic, or null when the topic isn't one. */
export function vehicleIdFromTopic(topic: string): string | null {
  const parts = topic.split("/");
  if (parts.length !== 3 || parts[0] !== "fleet" || parts[2] !== "telemetry") return null;
  return VEHICLE_ID.test(parts[1]!) ? parts[1]! : null;
}

/**
 * What a vehicle publishes: one fix as JSON. The vehicle id comes from the topic,
 * so a device can't speak for another; the source and envelope fields are filled
 * in by the bridge.
 */
const DEVICE_FIELDS = new Set([
  "ts",
  "lat",
  "lon",
  "speed_mps",
  "heading_deg",
  "altitude_m",
  "accuracy_m",
  "battery_pct",
  "callsign",
  "event_id",
  "asset_type",
  "signature",
  "asset_metadata",
]);

export type FixResult = { ok: true; event: TelemetryEvent } | { ok: false; error: string };

export interface FixOptions {
  /** `source` on the telemetry event (default `fleet-mqtt`). */
  source: string;
  /** Stamp for fixes that carry no `ts` (a device without a clock). */
  receivedAt: Date;
}

/** Turns one MQTT message into a validated telemetry event. */
export function fleetMessageToEvent(topic: string, payload: Buffer | Uint8Array, opts: FixOptions): FixResult {
  const vehicleId = vehicleIdFromTopic(topic);
  if (vehicleId === null) return { ok: false, error: `topic: not fleet/<vehicle-id>/telemetry: ${topic.slice(0, 200)}` };
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(payload).toString("utf8"));
  } catch (error) {
    return { ok: false, error: `(root): invalid JSON: ${(error as Error).message}` };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: "(root): must be a JSON object" };
  }
  const fix = body as Record<string, unknown>;
  const unknown = Object.keys(fix).filter((k) => !DEVICE_FIELDS.has(k));
  if (unknown.length > 0) return { ok: false, error: unknown.map((k) => `${k}: unknown field`).join("; ") };

  const ts = fix.ts ?? opts.receivedAt.toISOString();
  const tsMs = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
  return parseTelemetryEvent({
    ...fix,
    schema_version: 1,
    source: opts.source,
    external_id: vehicleId,
    asset_type: fix.asset_type ?? "vehicle",
    ts,
    // Stable per fix, so a redelivered message is recognisably the same event.
    event_id: fix.event_id ?? `${opts.source}:${vehicleId}:${Number.isNaN(tsMs) ? "?" : tsMs}`,
  });
}
