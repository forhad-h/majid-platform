import { DEFAULT_H3_RESOLUTION, decodeTelemetryMessage, Topics } from "@majid/contracts";
import { toRow, type ClickHouse, type TelemetryRow } from "@majid/analytics";
import { telemetryTopics, type Consumer, type Kafka } from "@majid/kafka";

export interface AnalyticsSinkOptions {
  kafka: Kafka;
  clickhouse: Pick<ClickHouse, "insert">;
  groupId?: string;
  fromBeginning?: boolean;
  h3Resolution?: number;
  partitionsConsumedConcurrently?: number;
}

export interface SinkStats {
  batches: number;
  rows: number;
  skipped: number;
}

/** Decodes a batch of Kafka values into ClickHouse rows; undecodable ones are skipped (the writer dead-letters them). */
export function toRows(values: (Buffer | null)[], h3Resolution: number): { rows: TelemetryRow[]; skipped: number } {
  const rows: TelemetryRow[] = [];
  let skipped = 0;
  for (const v of values) {
    const r = decodeTelemetryMessage(v);
    if (r.ok) rows.push(toRow(r.event, h3Resolution));
    else skipped += 1;
  }
  return { rows, skipped };
}

/**
 * Copies `telemetry.raw` into ClickHouse in its own consumer group, one insert per
 * Kafka batch, committing offsets only after the insert. A crash means the batch is
 * inserted again; the ReplacingMergeTree keeps one row per (source, asset, ts).
 */
export class AnalyticsSink {
  readonly stats: SinkStats = { batches: 0, rows: 0, skipped: 0 };
  private readonly consumer: Consumer;

  constructor(private readonly opts: AnalyticsSinkOptions) {
    this.consumer = opts.kafka.consumer({ groupId: opts.groupId ?? "analytics-sink", allowAutoTopicCreation: false });
  }

  get consumerForTests(): Consumer {
    return this.consumer;
  }

  async start(): Promise<void> {
    await this.consumer.connect();
    await this.consumer.subscribe({ topics: telemetryTopics(), fromBeginning: this.opts.fromBeginning ?? true });
    const res = this.opts.h3Resolution ?? DEFAULT_H3_RESOLUTION;
    await this.consumer.run({
      partitionsConsumedConcurrently: this.opts.partitionsConsumedConcurrently ?? 4,
      eachBatchAutoResolve: false,
      eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }) => {
        if (!isRunning() || isStale() || batch.messages.length === 0) return;
        const { rows, skipped } = toRows(
          batch.messages.map((m) => m.value),
          res,
        );
        await this.opts.clickhouse.insert("telemetry", rows);
        resolveOffset(batch.lastOffset());
        await commitOffsetsIfNecessary();
        await heartbeat();
        this.stats.batches += 1;
        this.stats.rows += rows.length;
        this.stats.skipped += skipped;
      },
    });
  }

  async stop(): Promise<void> {
    await this.consumer.disconnect();
  }
}
