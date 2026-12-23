import { randomUUID } from "node:crypto";
import { Topics } from "@majid/contracts";
import type { IHeaders, Kafka } from "@majid/kafka";

export interface DlqEntry {
  partition: number;
  offset: string;
  key: string | null;
  value: Buffer | null;
  error: string;
  sourceTopic: string | null;
  sourceOffset: string | null;
  replayed: boolean;
  headers: Record<string, string>;
}

export interface DlqFilter {
  /** Only entries whose error contains this text. */
  errorContains?: string;
  /** Only entries at or after this time. */
  since?: Date;
  limit?: number;
}

function headerText(h: IHeaders | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h ?? {})) {
    if (v === undefined) continue;
    out[k] = Array.isArray(v) ? v.map(String).join(",") : v.toString();
  }
  return out;
}

/** Reads the whole DLQ (oldest first) with a throwaway consumer group, then stops. */
export async function readDlq(kafka: Kafka, filter: DlqFilter = {}, topic: string = Topics.TelemetryDlq): Promise<DlqEntry[]> {
  const admin = kafka.admin();
  await admin.connect();
  const groupId = `dlq-inspect-${randomUUID()}`;
  try {
    const ends = new Map<number, bigint>();
    for (const o of await admin.fetchTopicOffsets(topic)) {
      const high = BigInt(o.high);
      if (high > BigInt(o.low)) ends.set(o.partition, high - 1n);
    }
    if (ends.size === 0) return [];
    const entries: DlqEntry[] = [];
    const consumer = kafka.consumer({ groupId, allowAutoTopicCreation: false });
    await consumer.connect();
    try {
      await consumer.subscribe({ topic, fromBeginning: true });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out reading ${topic}`)), 60_000);
        consumer
          .run({
            eachMessage: async ({ partition, message }) => {
              const headers = headerText(message.headers);
              const ts = new Date(Number(message.timestamp));
              const error = headers["x-error"] ?? "";
              const keep =
                (!filter.errorContains || error.includes(filter.errorContains)) && (!filter.since || ts >= filter.since);
              if (keep) {
                entries.push({
                  partition,
                  offset: message.offset,
                  key: message.key?.toString() ?? null,
                  value: message.value,
                  error,
                  sourceTopic: headers["x-source-topic"] ?? null,
                  sourceOffset: headers["x-source-offset"] ?? null,
                  replayed: headers["x-replayed-from"] !== undefined,
                  headers,
                });
              }
              if (BigInt(message.offset) >= (ends.get(partition) ?? -1n)) ends.delete(partition);
              if (ends.size === 0) {
                clearTimeout(timer);
                resolve();
              }
            },
          })
          .catch(reject);
      });
    } finally {
      await consumer.disconnect();
    }
    entries.sort((a, b) => a.partition - b.partition || Number(BigInt(a.offset) - BigInt(b.offset)));
    return filter.limit ? entries.slice(0, filter.limit) : entries;
  } finally {
    await admin.deleteGroups([groupId]).catch(() => {});
    await admin.disconnect();
  }
}

/**
 * Sends DLQ entries back to `telemetry.raw` as they are, marked with where they came
 * from. Use it after fixing what rejected them (a schema, a bug, a missing device);
 * the writer is idempotent on (asset, ts), so a second replay writes nothing twice.
 */
export async function replayDlq(kafka: Kafka, entries: readonly DlqEntry[], target: string = Topics.TelemetryRaw): Promise<number> {
  const sendable = entries.filter((e) => e.value !== null);
  if (sendable.length === 0) return 0;
  const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1, allowAutoTopicCreation: false });
  await producer.connect();
  try {
    await producer.send({
      topic: target,
      messages: sendable.map((e) => ({
        key: e.key,
        value: e.value,
        headers: { "x-replayed-from": `${Topics.TelemetryDlq}:${e.partition}:${e.offset}` },
      })),
    });
  } finally {
    await producer.disconnect();
  }
  return sendable.length;
}
