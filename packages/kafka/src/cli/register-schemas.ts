import { registerTelemetrySchema, schemaRegistryFromEnv, schemaRegistryLeaderFromEnv, TELEMETRY_COMPATIBILITY, TELEMETRY_SUBJECT } from "../schema.ts";

const registry = schemaRegistryFromEnv();
const id = await registerTelemetrySchema(registry, schemaRegistryLeaderFromEnv());
console.log(`${TELEMETRY_SUBJECT}: schema id ${id}, compatibility ${TELEMETRY_COMPATIBILITY} (${registry.url})`);
