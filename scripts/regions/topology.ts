/**
 * The local three-region setup (plan 16): which ports each region's services use,
 * and the MirrorMaker 2 configuration that copies telemetry between the regions.
 * `infra/compose/docker-compose.regions.yml` runs the brokers and MirrorMaker 2;
 * the services run on the host, one set per region.
 */
import { mirrorMaker2Properties } from "bayt-al-hikma/failover";
import { Topics } from "@majid/contracts";

export const REGIONS = ["a", "b", "c"] as const;
export type Region = (typeof REGIONS)[number];

export interface RegionPorts {
  kafka: number;
  schemaRegistry: number;
  gateway: number;
  queryApi: number;
  /** Redis database number on the shared Redis. */
  redisDb: number;
}

export const PORTS: Record<Region, RegionPorts> = {
  a: { kafka: 19192, schemaRegistry: 18181, gateway: 8481, queryApi: 8491, redisDb: 1 },
  b: { kafka: 19292, schemaRegistry: 18281, gateway: 8482, queryApi: 8492, redisDb: 2 },
  c: { kafka: 19392, schemaRegistry: 18381, gateway: 8483, queryApi: 8493, redisDb: 3 },
};

/** One Postgres and one Redis hold every region's own database, to save memory on one machine. */
export const PG_PORT = 15432;
export const REDIS_PORT = 16379;

/** The region whose schema registry gives out ids while it is up; the others hold copies (ADR 0016). */
export const SCHEMA_LEADER: Region = "a";

/** The environment one region's services run with. */
export function regionEnv(region: Region, extra: Record<string, string> = {}): Record<string, string> {
  const p = PORTS[region];
  return {
    MAJID_REGION: region,
    MAJID_REGIONS: REGIONS.join(","),
    KAFKA_BROKERS: `localhost:${p.kafka}`,
    SCHEMA_REGISTRY_URL: `http://localhost:${p.schemaRegistry}`,
    // Every region's registry, in the agreed order: a registers while it is up, then b.
    SCHEMA_REGISTRIES: REGIONS.map((r) => `${r}=http://localhost:${PORTS[r].schemaRegistry}`).join(","),
    DATABASE_URL: `postgres://majid:majid@localhost:${PG_PORT}/majid_${region}`,
    REDIS_URL: `redis://localhost:${REDIS_PORT}/${p.redisDb}`,
    ...extra,
  };
}

/** MirrorMaker 2 inside the compose network: each region's broker at redpanda-<region>:9092. */
export function composeMirrorConfig(): string {
  return mirrorMaker2Properties({
    clusters: Object.fromEntries(REGIONS.map((r) => [r, `redpanda-${r}:9092`])),
    topics: [Topics.TelemetryRaw, Topics.VehicleState, Topics.StateChanges],
    replicationFactor: 1,
    refreshSeconds: 5,
  });
}

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(composeMirrorConfig());
