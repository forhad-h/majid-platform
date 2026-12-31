import { DEFAULT_H3_RESOLUTION, decodeTelemetryMessage, Topics } from "@majid/contracts";
import { isTransientClickHouseError, newRows, toRow, type ClickHouse, type TelemetryRow } from "@majid/analytics";
import { retryTransient } from "@majid/db";
import { telemetryTopics, type Consumer, type Kafka } from "@majid/kafka";
import { exitOnConsumerCrash } from "@majid/kafka";

export interface AnalyticsSinkOptions {
  /** End the process if the consumer stops for good (services set it; tests don't). */
  exitOnCrash?: boolean;
  kafka: Kafka;
  clickhouse: Pick<ClickHouse, "insert" | "query">;
  groupId?: string;
  fromBeginning?: boolean;
  h3Resolution?: number;
  partitionsConsumedConcurrently?: number;
  log?: { warn(obj: object, msg?: string): void };
}

export interface SinkStats {
  batches: number;
  rows: number;
  skipped: number;
  /** Fixes already in ClickHouse (a failover copy or a redelivered batch), not inserted again. */
  duplicates: number;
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
 * Copies `telemetry.raw` (and the topics mirrored from other regions) into
 * ClickHouse in its own consumer group, one insert per Kafka batch, committing
 * offsets only after the insert. Before inserting it drops the fixes ClickHouse
 * already holds, so the rollups count each fix once: a fix two regions accepted
 * during a failover arrives on two topics, and a crash redelivers a batch. Lookup
 * and insert run one batch at a time, so two copies in concurrent batches can't
 * both pass; that is why the sink runs as one replica per region.
 */
export class AnalyticsSink {
  readonly stats: SinkStats = { batches: 0, rows: 0, skipped: 0, duplicates: 0 };
  private readonly consumer: Consumer;
  private serial: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: AnalyticsSinkOptions) {
    this.consumer = opts.kafka.consumer({ groupId: opts.groupId ?? "analytics-sink", allowAutoTopicCreation: false });
  }

  get consumerForTests(): Consumer {
    return this.consumer;
  }

  async start(): Promise<void> {
    await this.consumer.connect();
    if (this.opts.exitOnCrash) exitOnConsumerCrash(this.consumer, "analytics-sink");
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
        // ClickHouse going away (a replica failing, the load balancer moving) is
        // waited out here, keeping the partitions; offsets are committed only
        // once the batch is stored.
        const { inserted, duplicates } = await retryTransient(() => this.store(rows), {
          heartbeat,
          stillWanted: () => isRunning() && !isStale(),
          isTransient: isTransientClickHouseError,
          heartbeatEveryMs: 3_000,
          onRetry: (e, attempt, waitMs) => {
            if (attempt === 1 || attempt % 10 === 0)
              this.opts.log?.warn({ err: (e as Error).message, attempt, waitMs, partition: batch.partition }, "ClickHouse unavailable; retrying the batch");
          },
        });
        resolveOffset(batch.lastOffset());
        await commitOffsetsIfNecessary();
        await heartbeat();
        this.stats.batches += 1;
        this.stats.rows += inserted;
        this.stats.skipped += skipped;
        this.stats.duplicates += duplicates;
      },
    });
  }

  /** Inserts the rows ClickHouse doesn't hold yet; one call at a time. */
  store(rows: readonly TelemetryRow[]): Promise<{ inserted: number; duplicates: number }> {
    const run = this.serial.then(async () => {
      const fresh = await newRows(this.opts.clickhouse, rows);
      await this.opts.clickhouse.insert("telemetry", fresh.rows);
      return { inserted: fresh.rows.length, duplicates: fresh.duplicates };
    });
    this.serial = run.catch(() => undefined);
    return run;
  }

  async stop(): Promise<void> {
    await this.consumer.disconnect();
  }
}
