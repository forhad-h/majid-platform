import { TELEMETRY_PROTO, telemetryEncoder, Topics, type TelemetryEncoder, type TelemetryEncoding } from "@majid/contracts";
import { SchemaRegistryClient, valueSubject, type CompatibilityLevel } from "bayt-al-hikma/schema-registry";

export { SchemaRegistryClient, SchemaRegistryError, valueSubject } from "bayt-al-hikma/schema-registry";

/** Subject the v2 telemetry schema is registered under (TopicNameStrategy). */
export const TELEMETRY_SUBJECT = valueSubject(Topics.TelemetryRaw);

/**
 * Every new version must still be readable by consumers on the previous one, so
 * consumers upgrade first and producers follow (the registry rejects anything else).
 */
export const TELEMETRY_COMPATIBILITY: CompatibilityLevel = "BACKWARD";

export function schemaRegistryFromEnv(env: NodeJS.ProcessEnv = process.env): SchemaRegistryClient {
  return new SchemaRegistryClient({
    url: env.SCHEMA_REGISTRY_URL ?? "http://localhost:18081",
    username: env.SCHEMA_REGISTRY_USERNAME,
    password: env.SCHEMA_REGISTRY_PASSWORD,
  });
}

/**
 * Pins the subject's compatibility level and registers the v2 telemetry schema,
 * returning its id. Registering the same schema again returns the same id, so
 * every producer can call this at startup.
 */
export async function registerTelemetrySchema(registry: SchemaRegistryClient): Promise<number> {
  await registry.setCompatibility(TELEMETRY_SUBJECT, TELEMETRY_COMPATIBILITY);
  return registry.register(TELEMETRY_SUBJECT, { schema: TELEMETRY_PROTO, schemaType: "PROTOBUF" });
}

export function telemetryEncodingFromEnv(env: NodeJS.ProcessEnv = process.env): TelemetryEncoding {
  const v = (env.TELEMETRY_ENCODING ?? "protobuf").toLowerCase();
  if (v !== "protobuf" && v !== "json") throw new Error(`TELEMETRY_ENCODING must be protobuf or json, got ${v}`);
  return v;
}

/**
 * The encoder a producer should use: Protobuf v2 (default; registers the schema
 * first) or v1 JSON when TELEMETRY_ENCODING=json.
 */
export async function telemetryEncoderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ encoding: TelemetryEncoding; schemaId?: number; encode: TelemetryEncoder }> {
  const encoding = telemetryEncodingFromEnv(env);
  if (encoding === "json") return { encoding, encode: telemetryEncoder("json") };
  const schemaId = await registerTelemetrySchema(schemaRegistryFromEnv(env));
  return { encoding, schemaId, encode: telemetryEncoder("protobuf", schemaId) };
}
