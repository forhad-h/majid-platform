import { decodeTelemetryMessage, Topics } from "@majid/contracts";
import { telemetryTopics, type Consumer, type Kafka, type KafkaMessage } from "@majid/kafka";
import { exitOnConsumerCrash } from "@majid/kafka";
import { fixFromEvent, newestPerAsset, type PositionCache, type PositionFix } from "@majid/positions";

export interface UpdaterStats {
  batches: number;
  received: number;
  applied: number;
  stale: number;
  invalid: number;
  pruned: number;
}

export interface PositionCacheUpdaterOptions {
  /** End the process if the consumer stops for good (services set it; tests don't). */
  exitOnCrash?: boolean;
  kafka: Kafka;
  cache: PositionCache;
  groupId: string;
  h3Resolution: number;
  partitionsConsumedConcurrently?: number;
  fromBeginning?: boolean;
  onApplied?: (fixes: PositionFix[]) => void;
}

/** Turns a Kafka batch into one fix per asset; invalid messages are counted and skipped. */
export function fixesFromMessages(messages: KafkaMessage[], h3Resolution: number): { fixes: PositionFix[]; invalid: number } {
  const fixes: PositionFix[] = [];
  let invalid = 0;
  for (const m of messages) {
    const r = decodeTelemetryMessage(m.value);
    if (r.ok) fixes.push(fixFromEvent(r.event, h3Resolution));
    else invalid += 1;
  }
  return { fixes: newestPerAsset(fixes), invalid };
}

/**
 * A second consumer group on `telemetry.raw` that keeps the Redis current-position
 * cache and publishes each change for the WebSocket gateways. It runs beside the
 * database writer, not after it, so the map hears of a fix without waiting for
 * TimescaleDB. Invalid messages are skipped here; the writer dead-letters them.
 *
 * Offsets are committed after Redis has the batch, so a crash means redelivery,
 * which the cache ignores because it only takes fixes newer than the one it holds.
 */
export class PositionCacheUpdater {
  readonly stats: UpdaterStats = { batches: 0, received: 0, applied: 0, stale: 0, invalid: 0, pruned: 0 };
  readonly consumer: Consumer;

  constructor(private readonly opts: PositionCacheUpdaterOptions) {
    this.consumer = opts.kafka.consumer({ groupId: opts.groupId, allowAutoTopicCreation: false, maxWaitTimeInMs: 250 });
  }

  async start(): Promise<void> {
    await this.consumer.connect();
    if (this.opts.exitOnCrash) exitOnConsumerCrash(this.consumer, "position-cache");
    await this.consumer.subscribe({ topics: telemetryTopics(), fromBeginning: this.opts.fromBeginning ?? false });
    await this.consumer.run({
      partitionsConsumedConcurrently: this.opts.partitionsConsumedConcurrently ?? 1,
      eachBatchAutoResolve: false,
      eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }) => {
        if (!isRunning() || isStale() || batch.messages.length === 0) return;
        const { fixes, invalid } = fixesFromMessages(batch.messages, this.opts.h3Resolution);
        const applied = await this.opts.cache.apply(fixes);
        if (applied.length > 0) await this.opts.cache.publish(applied);
        resolveOffset(batch.lastOffset());
        await commitOffsetsIfNecessary();
        await heartbeat();
        this.stats.batches += 1;
        this.stats.received += batch.messages.length;
        this.stats.applied += applied.length;
        this.stats.stale += fixes.length - applied.length;
        this.stats.invalid += invalid;
        this.opts.onApplied?.(applied);
      },
    });
  }

  async prune(retentionSeconds: number): Promise<number> {
    const n = await this.opts.cache.prune(retentionSeconds);
    this.stats.pruned += n;
    return n;
  }

  async stop(): Promise<void> {
    await this.consumer.disconnect();
  }
}
