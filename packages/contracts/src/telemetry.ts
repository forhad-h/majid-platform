import { z } from "zod";

export const ASSET_TYPES = ["vehicle", "aircraft", "vessel", "person", "other"] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

/** Current version of the telemetry event envelope. Bump on breaking changes. */
export const TELEMETRY_SCHEMA_VERSION = 1 as const;

const finite = () => z.number().refine(Number.isFinite, "must be a finite number");

/**
 * Telemetry event v1, as carried on `telemetry.raw` (JSON for now; Protobuf with a
 * schema registry is a later plan, see design/build-roadmap.md).
 *
 * One event is one position fix for one asset. The asset is identified by
 * (`source`, `external_id`), which matches the `assets` table's unique key.
 */
export const TelemetryEventSchema = z
  .object({
    schema_version: z.literal(TELEMETRY_SCHEMA_VERSION),
    /** Unique per fix; used for tracing and de-duplication. */
    event_id: z.string().min(1).max(200),
    /** Ingestion channel, e.g. `opensky`, `fleet-mqtt`, `sim`. */
    source: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/, "lowercase slug"),
    /** IMEI, plate, ICAO24 address, MMSI, ... */
    external_id: z.string().min(1).max(128),
    asset_type: z.enum(ASSET_TYPES),
    callsign: z.string().max(64).nullable().optional(),
    /** Time of the fix (not of ingestion), ISO-8601 with offset. */
    ts: z.iso.datetime({ offset: true }),
    lat: finite().min(-90).max(90),
    lon: finite().min(-180).max(180),
    speed_mps: finite().min(0).nullable().optional(),
    heading_deg: finite().min(0).max(360).nullable().optional(),
    altitude_m: finite().nullable().optional(),
    accuracy_m: finite().min(0).nullable().optional(),
    battery_pct: finite().min(0).max(100).nullable().optional(),
    /** Signature from the edge device (verified in a later plan). */
    signature: z.string().max(1024).nullable().optional(),
    /** Slow-changing asset attributes, merged into `assets.metadata`. */
    asset_metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export type TelemetryEvent = z.infer<typeof TelemetryEventSchema>;

/** Kafka message key: keeps every fix of one asset on one partition, in order. */
export function assetKey(e: Pick<TelemetryEvent, "source" | "external_id">): string {
  return `${e.source}:${e.external_id}`;
}

export type ParseResult =
  | { ok: true; event: TelemetryEvent }
  | { ok: false; error: string };

/** Parse an unknown value (e.g. a decoded Kafka payload) into a telemetry event. */
export function parseTelemetryEvent(value: unknown): ParseResult {
  const r = TelemetryEventSchema.safeParse(value);
  if (r.success) return { ok: true, event: r.data };
  return { ok: false, error: formatIssues(r.error) };
}

export function formatIssues(err: z.ZodError): string {
  return err.issues
    .map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("; ");
}

/** Decode a raw Kafka value (UTF-8 JSON) into a telemetry event. */
export function decodeTelemetryMessage(value: Buffer | null): ParseResult {
  if (!value) return { ok: false, error: "empty message value" };
  let json: unknown;
  try {
    json = JSON.parse(value.toString("utf8"));
  } catch (e) {
    return { ok: false, error: `invalid JSON: ${(e as Error).message}` };
  }
  return parseTelemetryEvent(json);
}

export function encodeTelemetryMessage(e: TelemetryEvent): Buffer {
  return Buffer.from(JSON.stringify(e), "utf8");
}
