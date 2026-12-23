import { randomUUID } from "node:crypto";
import { Topics } from "@majid/contracts";
import type { Kafka, Message, Producer } from "@majid/kafka";
import { decodeMarker, encodeMarker, type OutboxRecord, type OutboxSink, type RelayMarker } from "bayt-al-hikma/outbox";

export const MARKER_KEY = "outbox-relay";

export interface KafkaOutboxSinkOptions {
  /** Same id on every start, so a new relay fences a stalled old one. */
  transactionalId: string;
  stateTopic?: string;
  /** How far back from the end of the state topic to look for the last marker. */
  lookback?: number;
  /** Test hook: runs inside the open transaction, just before commit. */
  beforeCommit?: (records: readonly OutboxRecord[]) => void | Promise<void>;
}

/**
 * Publishes outbox rows with a Kafka transaction: the rows and a marker naming
 * their ids land together or not at all. Readers that use `read_committed` (the
 * kafkajs default) never see a batch whose transaction did not commit.
 */
export class KafkaOutboxSink implements OutboxSink {
  private readonly producer: Producer;
  private readonly stateTopic: string;

  constructor(
    private readonly kafka: Kafka,
    private readonly opts: KafkaOutboxSinkOptions,
  ) {
    this.stateTopic = opts.stateTopic ?? Topics.OutboxRelayState;
    this.producer = kafka.producer({
      transactionalId: opts.transactionalId,
      idempotent: true,
      maxInFlightRequests: 1,
      allowAutoTopicCreation: false,
    });
  }

  /** Connecting initialises the transactional id, which aborts any transaction a crashed relay left open. */
  async connect(): Promise<void> {
    await this.producer.connect();
  }

  async disconnect(): Promise<void> {
    await this.producer.disconnect();
  }

  async publish(records: readonly OutboxRecord[], marker: RelayMarker): Promise<void> {
    const byTopic = new Map<string, Message[]>();
    for (const r of records) {
      const list = byTopic.get(r.topic) ?? [];
      list.push({ key: r.key, value: r.payload, headers: { ...r.headers, "x-outbox-id": r.id } });
      byTopic.set(r.topic, list);
    }
    const tx = await this.producer.transaction();
    try {
      for (const [topic, messages] of byTopic) await tx.send({ topic, messages });
      await tx.send({ topic: this.stateTopic, messages: [{ key: MARKER_KEY, value: encodeMarker(marker) }] });
      await this.opts.beforeCommit?.(records);
      await tx.commit();
    } catch (e) {
      await tx.abort().catch(() => {});
      throw e;
    }
  }

  /** Reads the newest committed marker from the end of the state topic. */
  async lastMarker(): Promise<RelayMarker | null> {
    const admin = this.kafka.admin();
    await admin.connect();
    let high: bigint;
    try {
      const offsets = await admin.fetchTopicOffsets(this.stateTopic);
      high = BigInt(offsets.find((o) => o.partition === 0)?.high ?? "0");
    } finally {
      await admin.disconnect();
    }
    if (high === 0n) return null;
    const from = high > BigInt(this.opts.lookback ?? 1000) ? high - BigInt(this.opts.lookback ?? 1000) : 0n;
    const groupId = `outbox-relay-recover-${randomUUID()}`;
    const consumer = this.kafka.consumer({ groupId, readUncommitted: false, allowAutoTopicCreation: false });
    let last: RelayMarker | null = null;
    await consumer.connect();
    try {
      await consumer.subscribe({ topic: this.stateTopic, fromBeginning: true });
      await new Promise<void>((resolve, reject) => {
        let idle: NodeJS.Timeout | undefined;
        // With read_committed, the last offsets are transaction markers that are never
        // delivered, so "done" is: the newest data offset was seen, or nothing more came.
        const finish = () => {
          clearTimeout(idle);
          clearTimeout(cap);
          resolve();
        };
        const cap = setTimeout(finish, 15_000);
        const bump = (ms: number) => {
          clearTimeout(idle);
          idle = setTimeout(finish, ms);
        };
        consumer.on(consumer.events.GROUP_JOIN, () => {
          consumer.seek({ topic: this.stateTopic, partition: 0, offset: from.toString() });
          bump(5_000);
        });
        consumer
          .run({
            eachMessage: async ({ message }) => {
              if (message.key?.toString() === MARKER_KEY && message.value) last = decodeMarker(message.value.toString());
              bump(BigInt(message.offset) >= high - 2n ? 300 : 1_500);
            },
          })
          .catch(reject);
      });
    } finally {
      await consumer.disconnect();
      const admin2 = this.kafka.admin();
      await admin2.connect();
      await admin2.deleteGroups([groupId]).catch(() => {});
      await admin2.disconnect();
    }
    return last;
  }
}
