import { assetKey, Topics, type TelemetryEvent } from "@majid/contracts";
import { exitOnConsumerCrash, telemetryTopics, type Consumer, type Kafka, type KafkaMessage, type Producer } from "@majid/kafka";
import { decodeBatch, type InvalidMessage } from "./decode.ts";
import { SpanKind, SpanStatusCode, context, extractTraceContext, getTracer, lazyCounter, lazyHistogram } from "@majid/telemetry";
import { retryTransient, writeIsolatingPoison } from "./poison.ts";
import type { TelemetryRepository, WriteResult } from "./repository.ts";

const tracer = getTracer("@majid/telemetry-writer");
const writtenEvents = lazyCounter("@majid/telemetry-writer", "majid.writer.events", {
  description: "Telemetry messages by result (inserted, duplicate, dead_lettered)",
});
const batchDuration = lazyHistogram("@majid/telemetry-writer", "majid.writer.batch.duration", {
  description: "Time to decode, write and dead-letter one batch",
  unit: "s",
});
const consumerLag = lazyHistogram("@majid/telemetry-writer", "majid.writer.consumer.lag", {
  description: "Messages behind the partition's end when a batch is fetched",
  unit: "{message}",
});

export interface WriterStats {
  batches: number;
  received: number;
  inserted: number;
  duplicates: number;
  deadLettered: number;
}

export interface TelemetryWriterOptions {
  /** End the process if the consumer stops for good (services set it; tests don't). */
  exitOnCrash?: boolean;
  /** Topics to read; default `telemetryTopics()` (the local topic and, multi-region, the copies). */
  topics?: string[];
  kafka: Kafka;
  repository: TelemetryRepository;
  groupId: string;
  partitionsConsumedConcurrently?: number;
  fromBeginning?: boolean;
  onBatch?: (r: WriteResult & { deadLettered: number }) => void;
  log?: { warn(obj: object, msg?: string): void; error(obj: object, msg?: string): void };
}

/**
 * Consumes `telemetry.raw` and writes to TimescaleDB.
 *
 * Delivery: offsets are committed only after the batch is in the database (and bad
 * messages are on the DLQ), so a crash means redelivery, never loss. Redelivery is
 * harmless because telemetry is unique on (asset_id, ts).
 *
 * Poison: a message the database rejects for a reason a retry won't fix goes to the
 * DLQ with a `db:` error (the rest of its batch is still written), so one bad row
 * can't stall a partition. Connection errors still fail the batch for a retry.
 * `npm run dlq -- list|replay` reads the DLQ and sends fixed messages back.
 */
export class TelemetryWriter {
  readonly stats: WriterStats = { batches: 0, received: 0, inserted: 0, duplicates: 0, deadLettered: 0 };
  private consumer: Consumer;
  private dlqProducer: Producer;

  constructor(private readonly opts: TelemetryWriterOptions) {
    this.consumer = opts.kafka.consumer({ groupId: opts.groupId, allowAutoTopicCreation: false });
    this.dlqProducer = opts.kafka.producer({ idempotent: true, maxInFlightRequests: 1 });
  }

  async start(): Promise<void> {
    await this.dlqProducer.connect();
    await this.consumer.connect();
    if (this.opts.exitOnCrash) exitOnConsumerCrash(this.consumer, "telemetry-writer");
    await this.consumer.subscribe({ topics: this.opts.topics ?? telemetryTopics(), fromBeginning: this.opts.fromBeginning ?? true });
    await this.consumer.run({
      partitionsConsumedConcurrently: this.opts.partitionsConsumedConcurrently ?? 1,
      eachBatchAutoResolve: false,
      eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }) => {
        if (!isRunning() || isStale() || batch.messages.length === 0) return;
        const started = Date.now();
        const t0 = performance.now();
        consumerLag.record(Number(batch.offsetLag()), { "messaging.kafka.partition": batch.partition });
        const { valid, validMessages, invalid } = decodeBatch(batch.messages);
        // A database outage (a restart, a failover) is waited out here, keeping the
        // partitions; offsets are committed only once the batch is stored.
        const { result, poison } = await retryTransient(() => writeIsolatingPoison(this.opts.repository, valid, validMessages), {
          heartbeat,
          stillWanted: () => isRunning() && !isStale(),
          onRetry: (e, attempt, waitMs) => {
            if (attempt === 1 || attempt % 10 === 0)
              this.opts.log?.warn({ err: (e as Error).message, attempt, waitMs, partition: batch.partition }, "database unavailable; retrying the batch");
          },
        });
        invalid.push(...poison);
        if (invalid.length > 0) await this.deadLetter(batch.topic, batch.partition, invalid);
        this.traceStored(batch.topic, batch.partition, valid, validMessages, new Set(poison.map((p) => p.message)), started);
        resolveOffset(batch.lastOffset());
        await commitOffsetsIfNecessary();
        await heartbeat();
        this.stats.batches += 1;
        this.stats.received += batch.messages.length;
        this.stats.inserted += result.inserted;
        this.stats.duplicates += result.duplicates;
        this.stats.deadLettered += invalid.length;
        batchDuration.record((performance.now() - t0) / 1000, { "messaging.kafka.partition": batch.partition });
        writtenEvents.add(result.inserted, { result: "inserted" });
        writtenEvents.add(result.duplicates, { result: "duplicate" });
        writtenEvents.add(invalid.length, { result: "dead_lettered" });
        this.opts.onBatch?.({ ...result, deadLettered: invalid.length });
      },
    });
  }

  /**
   * One span per traced message, under the producer's span from its headers, so a
   * trace runs from the HTTP request to the stored row. Untraced messages cost nothing.
   */
  private traceStored(
    topic: string,
    partition: number,
    events: TelemetryEvent[],
    messages: KafkaMessage[],
    poisoned: Set<KafkaMessage>,
    startedMs: number,
  ): void {
    for (let i = 0; i < events.length; i++) {
      const m = messages[i]!;
      if (!m.headers?.traceparent) continue;
      const parent = extractTraceContext(m.headers as Record<string, Buffer | string | undefined>, context.active());
      const e = events[i]!;
      const span = tracer.startSpan(
        "telemetry.store",
        {
          kind: SpanKind.CONSUMER,
          startTime: startedMs,
          attributes: {
            "messaging.system": "kafka",
            "messaging.destination.name": topic,
            "messaging.kafka.partition": partition,
            "messaging.kafka.offset": Number(m.offset),
            "majid.asset_key": assetKey(e),
            "majid.event_id": e.event_id,
            "majid.event_ts": e.ts,
            "db.system.name": "postgresql",
            "db.collection.name": "telemetry",
          },
        },
        parent,
      );
      if (poisoned.has(m)) span.setStatus({ code: SpanStatusCode.ERROR, message: "rejected by the database, sent to the DLQ" });
      span.end();
    }
  }

  private async deadLetter(topic: string, partition: number, invalid: InvalidMessage[]): Promise<void> {
    await this.dlqProducer.send({
      topic: Topics.TelemetryDlq,
      messages: invalid.map(({ message, error }) => ({
        key: message.key,
        value: message.value,
        headers: {
          "x-error": error.slice(0, 1000),
          "x-source-topic": topic,
          "x-source-partition": String(partition),
          "x-source-offset": message.offset,
        },
      })),
    });
  }

  async stop(): Promise<void> {
    await this.consumer.disconnect();
    await this.dlqProducer.disconnect();
  }
}
