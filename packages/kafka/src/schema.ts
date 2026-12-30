import { TELEMETRY_PROTO, telemetryEncoder, Topics, type TelemetryEncoder, type TelemetryEncoding } from "@majid/contracts";
import { copySchemas, SchemaRegistryClient, valueSubject, type CompatibilityLevel } from "bayt-al-hikma/schema-registry";

export { copySchemas, SchemaRegistryClient, SchemaRegistryError, valueSubject } from "bayt-al-hikma/schema-registry";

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
 * With several regions, one region's registry gives out schema ids and the others
 * hold copies with the same ids (ADR 0016): SCHEMA_REGISTRY_LEADER_URL names that
 * registry in every other region. Unset in the leader region and with one region.
 */
export function schemaRegistryLeaderFromEnv(env: NodeJS.ProcessEnv = process.env): SchemaRegistryClient | undefined {
  if (!env.SCHEMA_REGISTRY_LEADER_URL) return undefined;
  return new SchemaRegistryClient({
    url: env.SCHEMA_REGISTRY_LEADER_URL,
    username: env.SCHEMA_REGISTRY_LEADER_USERNAME,
    password: env.SCHEMA_REGISTRY_LEADER_PASSWORD,
    timeoutMs: 5_000,
  });
}

const TELEMETRY_SCHEMA = { schema: TELEMETRY_PROTO, schemaType: "PROTOBUF" } as const;

/**
 * Pins the subject's compatibility level and registers the v2 telemetry schema,
 * returning its id. Registering the same schema again returns the same id, so
 * every producer can call this at startup.
 *
 * With a leader registry (another region's), the schema is registered there and
 * copied into this region's registry with the leader's id, so every region's
 * records carry the same id. While the leader is unreachable, the id comes from
 * the copy this region already holds; a schema never copied yet is an error
 * rather than an id only this region knows.
 */
export async function registerTelemetrySchema(registry: SchemaRegistryClient, leader?: SchemaRegistryClient): Promise<number> {
  if (!leader) {
    await registry.setCompatibility(TELEMETRY_SUBJECT, TELEMETRY_COMPATIBILITY);
    return registry.register(TELEMETRY_SUBJECT, TELEMETRY_SCHEMA);
  }
  let id: number;
  try {
    await leader.setCompatibility(TELEMETRY_SUBJECT, TELEMETRY_COMPATIBILITY);
    id = await leader.register(TELEMETRY_SUBJECT, TELEMETRY_SCHEMA);
  } catch (error) {
    const held = await registry.lookup(TELEMETRY_SUBJECT, TELEMETRY_SCHEMA);
    if (held) return held.id;
    throw new Error(
      `the leader schema registry (${leader.url}) is unreachable and ${registry.url} has no copy of ${TELEMETRY_SUBJECT} yet: ${(error as Error).message}`,
    );
  }
  const result = await copySchemas(leader, registry, { subjects: [TELEMETRY_SUBJECT] });
  if (result.conflicts.length > 0)
    throw new Error(`${registry.url} holds ${TELEMETRY_SUBJECT} differently from the leader: ${result.conflicts.map((c) => c.reason).join("; ")}`);
  return id;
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
  const schemaId = await registerTelemetrySchema(schemaRegistryFromEnv(env), schemaRegistryLeaderFromEnv(env));
  return { encoding, schemaId, encode: telemetryEncoder("protobuf", schemaId) };
}
