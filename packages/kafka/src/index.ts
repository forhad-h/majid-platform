import { Kafka, logLevel, type Consumer, type ConsumerCrashEvent, type KafkaConfig, type Producer } from "kafkajs";
import { DevTopicConfig, Topics, type TopicName, type TopicSettings } from "@majid/contracts";
import { regionalTopics } from "bayt-al-hikma/failover";

export * from "kafkajs";

export function brokersFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.KAFKA_BROKERS ?? "localhost:19092")
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean);
}

export function createKafka(clientId: string, overrides: Partial<KafkaConfig> = {}): Kafka {
  return new Kafka({
    clientId,
    brokers: brokersFromEnv(),
    // KAFKA_SSL=true for brokers that only take TLS, such as MSK (deploy/terraform/aws).
    ...(process.env.KAFKA_SSL === "true" ? { ssl: true } : {}),
    // KAFKA_LOG_LEVEL=info or debug to see kafkajs's own account of reconnects and rebalances.
    logLevel: kafkaLogLevel(process.env.KAFKA_LOG_LEVEL),
    retry: { initialRetryTime: 300, retries: 8 },
    ...overrides,
  });
}

function kafkaLogLevel(v: string | undefined): logLevel {
  switch (v?.toLowerCase()) {
    case "debug":
      return logLevel.DEBUG;
    case "info":
      return logLevel.INFO;
    case "error":
      return logLevel.ERROR;
    default:
      return logLevel.WARN;
  }
}

/**
 * Idempotent producer: the broker drops retried duplicates, so a network retry
 * never writes an event twice. kafkajs requires one in-flight request for this.
 */
export function createIdempotentProducer(kafka: Kafka): Producer {
  return kafka.producer({ idempotent: true, maxInFlightRequests: 1, allowAutoTopicCreation: false });
}

/**
 * Multi-region settings (plan 16): MAJID_REGION names this region and MAJID_REGIONS
 * every region, comma separated. Unset, the platform runs as one region.
 */
export interface RegionSettings {
  region: string;
  regions: string[];
}

export function regionFromEnv(env: NodeJS.ProcessEnv = process.env): RegionSettings | null {
  const region = env.MAJID_REGION?.trim();
  if (!region) return null;
  const regions = (env.MAJID_REGIONS ?? region)
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  if (!regions.includes(region)) throw new Error(`MAJID_REGION ${region} is not in MAJID_REGIONS (${regions.join(", ")})`);
  return { region, regions };
}

/**
 * The topics that carry every region's telemetry: the local `telemetry.raw` and,
 * with several regions, MirrorMaker 2's copies of the others (`a.telemetry.raw`).
 * The writer, position cache and analytics sink read all of them, so each region
 * stores and shows the whole fleet. The alert engine reads only the local topic,
 * so one fix raises its alerts in one region.
 */
export function telemetryTopics(env: NodeJS.ProcessEnv = process.env): string[] {
  const r = regionFromEnv(env);
  return r ? regionalTopics(Topics.TelemetryRaw, r.region, r.regions) : [Topics.TelemetryRaw];
}

/**
 * The copies of the other regions' vehicle state changes (`a.vehicle.state`), which
 * a region's state mirror merges; empty with one region. The local topic is left
 * out: its changes are already in this region's documents.
 */
export function remoteVehicleStateTopics(env: NodeJS.ProcessEnv = process.env): string[] {
  const r = regionFromEnv(env);
  return r ? regionalTopics(Topics.VehicleState, r.region, r.regions).filter((t) => t !== Topics.VehicleState) : [];
}

/**
 * The copies of the other regions' geofence and device changes (`a.state.changes`),
 * which a region's state mirror applies; empty with one region.
 */
export function remoteStateChangeTopics(env: NodeJS.ProcessEnv = process.env): string[] {
  const r = regionFromEnv(env);
  return r ? regionalTopics(Topics.StateChanges, r.region, r.regions).filter((t) => t !== Topics.StateChanges) : [];
}

/** The topic layout to create: the dev topics plus, with several regions, the copies MirrorMaker 2 fills. */
export function topicLayout(env: NodeJS.ProcessEnv = process.env): Record<string, TopicSettings> {
  const layout: Record<string, TopicSettings> = { ...DevTopicConfig };
  for (const t of telemetryTopics(env)) layout[t] ??= DevTopicConfig[Topics.TelemetryRaw];
  for (const t of remoteVehicleStateTopics(env)) layout[t] ??= DevTopicConfig[Topics.VehicleState];
  for (const t of remoteStateChangeTopics(env)) layout[t] ??= DevTopicConfig[Topics.StateChanges];
  return layout;
}

/** Create the dev topics if they are missing. Safe to run repeatedly. */
export async function ensureTopics(
  kafka: Kafka,
  topics: Partial<Record<TopicName, TopicSettings>> | Record<string, TopicSettings> = topicLayout(),
  replicationFactor = 1,
): Promise<string[]> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const existing = new Set(await admin.listTopics());
    const missing = Object.entries(topics).filter(([name]) => !existing.has(name));
    if (missing.length > 0) {
      await admin.createTopics({
        waitForLeaders: true,
        topics: missing.map(([topic, cfg]) => ({
          topic,
          numPartitions: cfg!.numPartitions,
          replicationFactor,
          configEntries: Object.entries(cfg!.config ?? {}).map(([name, value]) => ({ name, value })),
        })),
      });
    }
    return missing.map(([name]) => name);
  } finally {
    await admin.disconnect();
  }
}
export * from "./schema.ts";

/**
 * Ends the process when a consumer crashes for good. kafkajs restarts a consumer
 * after a retriable error, but on any other (an error thrown from the handler that
 * it doesn't recognise, say) it disconnects and stays down while the process
 * lives on, consuming nothing. Exiting lets the orchestrator (Kubernetes, Docker's
 * restart policy) start it again, and it resumes from the last committed offset.
 */
export function exitOnConsumerCrash(
  consumer: Consumer,
  service: string,
  log?: { error(obj: object, msg?: string): void },
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  consumer.on(consumer.events.CRASH, (e: ConsumerCrashEvent) => {
    const { error, restart } = e.payload as { error: Error; restart: boolean };
    if (restart) return;
    const line = { service, err: error?.message ?? String(error) };
    if (log) log.error(line, "kafka consumer stopped for good; exiting so it is restarted");
    else process.stderr.write(`${JSON.stringify({ level: 50, msg: "kafka consumer stopped for good; exiting so it is restarted", ...line })}\n`);
    exit(1);
  });
}
