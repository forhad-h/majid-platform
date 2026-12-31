import { registerTelemetrySchema, schemaRegistryFromEnv, schemaRegistriesFromEnv, TELEMETRY_COMPATIBILITY, TELEMETRY_SUBJECT } from "../schema.ts";

const registry = schemaRegistryFromEnv();
const id = await registerTelemetrySchema(registry, schemaRegistriesFromEnv());
console.log(`${TELEMETRY_SUBJECT}: schema id ${id}, compatibility ${TELEMETRY_COMPATIBILITY} (${registry.url})`);
