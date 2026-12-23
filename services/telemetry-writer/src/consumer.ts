import { Topics } from "@majid/contracts";
import type { Consumer, Kafka, Producer } from "@majid/kafka";
import { decodeBatch, type InvalidMessage } from "./decode.ts";
import { writeIsolatingPoison } from "./poison.ts";
import type { TelemetryRepository, WriteResult } from "./repository.ts";

export interface WriterStats {
  batches: number;
  received: number;
  inserted: number;
  duplicates: number;
  deadLettered: number;
}

export interface TelemetryWriterOptions {
  kafka: Kafka;
  repository: TelemetryRepository;
  groupId: string;
  partitionsConsumedConcurrently?: number;
  fromBeginning?: boolean;
  onBatch?: (r: WriteResult & { deadLettered: number }) => void;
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
    await this.consumer.subscribe({ topic: Topics.TelemetryRaw, fromBeginning: this.opts.fromBeginning ?? true });
    await this.consumer.run({
      partitionsConsumedConcurrently: this.opts.partitionsConsumedConcurrently ?? 1,
      eachBatchAutoResolve: false,
      eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }) => {
        if (!isRunning() || isStale() || batch.messages.length === 0) return;
        const { valid, validMessages, invalid } = decodeBatch(batch.messages);
        const { result, poison } = await writeIsolatingPoison(this.opts.repository, valid, validMessages);
        invalid.push(...poison);
        if (invalid.length > 0) await this.deadLetter(batch.topic, batch.partition, invalid);
        resolveOffset(batch.lastOffset());
        await commitOffsetsIfNecessary();
        await heartbeat();
        this.stats.batches += 1;
        this.stats.received += batch.messages.length;
        this.stats.inserted += result.inserted;
        this.stats.duplicates += result.duplicates;
        this.stats.deadLettered += invalid.length;
        this.opts.onBatch?.({ ...result, deadLettered: invalid.length });
      },
    });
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
