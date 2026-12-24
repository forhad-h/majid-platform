import { Kafka, logLevel, type KafkaConfig, type Producer } from "kafkajs";
import { DevTopicConfig, type TopicName, type TopicSettings } from "@majid/contracts";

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
    logLevel: logLevel.WARN,
    retry: { initialRetryTime: 300, retries: 8 },
    ...overrides,
  });
}

/**
 * Idempotent producer: the broker drops retried duplicates, so a network retry
 * never writes an event twice. kafkajs requires one in-flight request for this.
 */
export function createIdempotentProducer(kafka: Kafka): Producer {
  return kafka.producer({ idempotent: true, maxInFlightRequests: 1, allowAutoTopicCreation: false });
}

/** Create the dev topics if they are missing. Safe to run repeatedly. */
export async function ensureTopics(
  kafka: Kafka,
  topics: Partial<Record<TopicName, TopicSettings>> = DevTopicConfig,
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
