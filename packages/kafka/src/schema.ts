import { TELEMETRY_PROTO, telemetryEncoder, Topics, type TelemetryEncoder, type TelemetryEncoding } from "@majid/contracts";
import {
  copySchemas,
  idBlock,
  registerInBlock,
  SchemaRegistryClient,
  SchemaRegistryError,
  valueSubject,
  type CompatibilityLevel,
  type IdBlock,
  type SchemaInput,
} from "bayt-al-hikma/schema-registry";

export { copySchemas, idBlock, registerInBlock, SchemaRegistryClient, SchemaRegistryError, valueSubject } from "bayt-al-hikma/schema-registry";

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

/** One region's schema registry, in the agreed order of regions. */
export interface RegionRegistry {
  region: string;
  client: SchemaRegistryClient;
  /** The ids this region registers with (its place in the order). */
  block: IdBlock;
  /** This region's own registry. */
  local: boolean;
}

/**
 * With several regions (ADR 0016), every region's registry in the agreed order,
 * from SCHEMA_REGISTRIES (`a=http://...,b=...,c=...`; the same in every region):
 * the first reachable one registers new schemas, each region with ids from its
 * own block, and every region copies the others'. This region's entry uses
 * SCHEMA_REGISTRY_URL. Undefined with one region.
 */
export function schemaRegistriesFromEnv(env: NodeJS.ProcessEnv = process.env): RegionRegistry[] | undefined {
  const list = (env.SCHEMA_REGISTRIES ?? "").trim();
  if (!list) return undefined;
  const own = env.MAJID_REGION?.trim() ?? "";
  const entries = list.split(",").map((pair, index) => {
    const [region, url] = pair.split("=").map((x) => x?.trim() ?? "");
    if (!region || !url) throw new Error(`SCHEMA_REGISTRIES: "${pair}" is not region=url`);
    return { region, url, index };
  });
  if (own && !entries.some((e) => e.region === own)) throw new Error(`SCHEMA_REGISTRIES does not list this region (${own})`);
  return entries.map(({ region, url, index }) => ({
    region,
    block: idBlock(index),
    local: region === own,
    client:
      region === own
        ? schemaRegistryFromEnv(env)
        : new SchemaRegistryClient({ url, username: env.SCHEMA_REGISTRY_USERNAME, password: env.SCHEMA_REGISTRY_PASSWORD, timeoutMs: 5_000 }),
  }));
}

/** A registry that didn't answer (as opposed to one that refused the schema). */
const unreachable = (e: unknown) => !(e instanceof SchemaRegistryError) || e.status >= 500;

/**
 * Registers a schema and returns its id, which every region's registry gives the
 * same schema. With one region, a plain register here. With several (`regions`,
 * in the agreed order), at the first region whose registry answers, with an id
 * from that region's block, then copied into this region's registry. So when the
 * first region is down, even for good, the next one takes over without ids ever
 * colliding. A schema this region already holds keeps its id while a region
 * before the one answering is down (it isn't registered anew).
 */
export async function registerSchema(
  local: SchemaRegistryClient,
  subject: string,
  input: SchemaInput,
  compatibility: CompatibilityLevel,
  regions?: readonly RegionRegistry[],
): Promise<{ id: number; registeredIn?: string }> {
  if (!regions) {
    await local.setCompatibility(subject, compatibility);
    return { id: await local.register(subject, input) };
  }
  const failed: string[] = [];
  for (const r of regions) {
    let id: number;
    try {
      await r.client.setCompatibility(subject, compatibility);
      id = await registerInBlock(r.client, subject, input, r.block);
    } catch (error) {
      if (!unreachable(error)) throw error;
      failed.push(`${r.region}: ${(error as Error).message}`);
      // Already held here: keep that id rather than register it in a later region.
      const held = await local.lookup(subject, input).catch(() => undefined);
      if (held) return { id: held.id };
      continue;
    }
    if (!r.local) {
      const result = await copySchemas(r.client, local, { subjects: [subject] });
      if (result.conflicts.length > 0)
        throw new Error(`${local.url} holds ${subject} differently from region ${r.region}: ${result.conflicts.map((c) => c.reason).join("; ")}`);
    }
    return { id, registeredIn: r.region };
  }
  throw new Error(`no region's schema registry answered for ${subject} (${failed.join("; ")})`);
}

const TELEMETRY_SCHEMA = { schema: TELEMETRY_PROTO, schemaType: "PROTOBUF" } as const;

/**
 * Pins the subject's compatibility level and registers the v2 telemetry schema,
 * returning its id (registerSchema: with several regions, at the first region
 * that answers). Registering the same schema again returns the same id, so every
 * producer can call this at startup.
 */
export async function registerTelemetrySchema(registry: SchemaRegistryClient, regions?: readonly RegionRegistry[]): Promise<number> {
  return (await registerSchema(registry, TELEMETRY_SUBJECT, TELEMETRY_SCHEMA, TELEMETRY_COMPATIBILITY, regions)).id;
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
  const schemaId = await registerTelemetrySchema(schemaRegistryFromEnv(env), schemaRegistriesFromEnv(env));
  return { encoding, schemaId, encode: telemetryEncoder("protobuf", schemaId) };
}
