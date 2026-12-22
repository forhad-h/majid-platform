/**
 * The plan 05 guarantee: the v2 telemetry schema is registered under
 * `telemetry.raw-value` with BACKWARD compatibility, and Redpanda's schema
 * registry rejects a breaking change. Needs SCHEMA_REGISTRY_URL (default matches
 * the compose file).
 */
import { describe, expect, it } from "vitest";
import { TELEMETRY_PROTO } from "@majid/contracts";
import {
  registerTelemetrySchema,
  schemaRegistryFromEnv,
  SchemaRegistryError,
  TELEMETRY_SUBJECT,
} from "@majid/kafka";

const registry = schemaRegistryFromEnv();
const proto = (schema: string) => ({ schema, schemaType: "PROTOBUF" as const });

describe("telemetry schema on the registry", () => {
  it("registers v2 under telemetry.raw-value with BACKWARD compatibility, idempotently", async () => {
    const id = await registerTelemetrySchema(registry);
    expect(await registerTelemetrySchema(registry)).toBe(id);
    expect(await registry.getCompatibility(TELEMETRY_SUBJECT)).toBe("BACKWARD");
    expect((await registry.getSchemaById(id)).schemaType).toBe("PROTOBUF");
  });

  it("accepts an added optional field", async () => {
    const added = TELEMETRY_PROTO.replace(
      "optional string asset_metadata_json = 15;",
      "optional string asset_metadata_json = 15;\n  optional double vertical_rate_mps = 16;",
    );
    expect(added).not.toBe(TELEMETRY_PROTO);
    expect((await registry.checkCompatibility(TELEMETRY_SUBJECT, proto(added))).compatible).toBe(true);
  });

  it.each([
    ["changing a field's type", ["double lat = 7;", "string lat = 7;"]],
    ["changing the timestamp to text", ["int64 ts_unix_ms = 6;", "string ts_unix_ms = 6;"]],
    ["renaming the message", ["message PositionEvent {", "message Position {"]],
  ])("rejects %s", async (_name, [from, to]) => {
    const breaking = TELEMETRY_PROTO.replace(from!, to!);
    expect(breaking).not.toBe(TELEMETRY_PROTO);
    expect((await registry.checkCompatibility(TELEMETRY_SUBJECT, proto(breaking))).compatible).toBe(false);
    const error = await registry.register(TELEMETRY_SUBJECT, proto(breaking)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SchemaRegistryError);
    expect((error as SchemaRegistryError).status).toBe(409);
  });
});
