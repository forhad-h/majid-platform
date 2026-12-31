import { retryTransient } from "@majid/db";
import { assetKey, decodeTelemetryMessage, Topics, type TelemetryEvent } from "@majid/contracts";
import type { AlertEvent } from "@majid/geofences";
import type { Consumer, Kafka, Producer } from "@majid/kafka";
import { exitOnConsumerCrash } from "@majid/kafka";
import { RuleEngine, type GeofenceSet, type SuddenStopRule } from "./rules.ts";
import type { AssetStateStore } from "./state-store.ts";

/** Where geofences come from and alerts go (PgGeofenceStore in production). */
export interface AlertStore {
  indexed(): Promise<GeofenceSet & { version: string }>;
  version(): Promise<string>;
  insertAlerts(alerts: readonly AlertEvent[]): Promise<number>;
}

export interface AlertEngineOptions {
  /** End the process if the consumer stops for good (services set it; tests don't). */
  exitOnCrash?: boolean;
  kafka: Kafka;
  store: AlertStore;
  groupId?: string;
  fromBeginning?: boolean;
  /** How often to look for changed geofences (default 2 s). */
  reloadMs?: number;
  suddenStop?: SuddenStopRule | null;
  partitionsConsumedConcurrently?: number;
  onAlerts?: (alerts: AlertEvent[]) => void;
  /**
   * Keeps per-asset state (geofences inside, recent speeds) across restarts and
   * rebalances. Without it, a restart starts every asset afresh: an asset that
   * left a geofence while the engine was down raises nothing.
   */
  stateStore?: AssetStateStore;
  /** Saved state older than this is forgotten (default 7 days). */
  stateTtlMs?: number;
  log?: { info(o: object, m?: string): void; warn(o: object, m?: string): void };
}

export interface AlertEngineStats {
  fixes: number;
  alerts: number;
  stored: number;
  geofences: number;
  reloads: number;
  /** Asset states brought back from the store. */
  restored: number;
}

/**
 * The stream processor: a consumer group of its own on `telemetry.raw`. Each batch
 * is evaluated in order, its alerts are stored (once each) and published to the
 * `alerts` topic, and only then is the batch's offset committed, so a crash
 * re-evaluates fixes rather than losing alerts.
 */
export class AlertEngine {
  readonly stats: AlertEngineStats = { fixes: 0, alerts: 0, stored: 0, geofences: 0, reloads: 0, restored: 0 };
  private readonly consumer: Consumer;
  private readonly producer: Producer;
  private rules!: RuleEngine;
  private version = "";
  private timer: NodeJS.Timeout | null = null;
  /** Set on every group join: partitions may have moved here, so load their saved state first. */
  private restoring: Promise<void> | null = null;
  private needRestore = false;

  constructor(private readonly opts: AlertEngineOptions) {
    this.consumer = opts.kafka.consumer({ groupId: opts.groupId ?? "alert-engine", allowAutoTopicCreation: false });
    this.producer = opts.kafka.producer({ idempotent: true, maxInFlightRequests: 1, allowAutoTopicCreation: false });
  }

  get consumerForTests(): Consumer {
    return this.consumer;
  }

  /** Loads the geofences again if any changed. */
  async reload(force = false): Promise<boolean> {
    const v = await this.opts.store.version();
    if (!force && v === this.version) return false;
    const set = await this.opts.store.indexed();
    if (this.rules) this.rules.setGeofences(set);
    else this.rules = new RuleEngine(set, this.opts.suddenStop === undefined ? undefined : this.opts.suddenStop);
    this.version = set.version;
    this.stats.geofences = set.geofences.length;
    this.stats.reloads += 1;
    this.opts.log?.info({ geofences: set.geofences.length }, "geofences loaded");
    return true;
  }

  /** Loads saved asset state into the rules (once per group join). */
  private async restoreState(): Promise<void> {
    const store = this.opts.stateStore;
    if (!store) return;
    const since = Date.now() - (this.opts.stateTtlMs ?? 7 * 86_400_000);
    const saved = await store.load(since);
    this.rules.restore(saved);
    this.stats.restored += saved.length;
    this.opts.log?.info({ assets: saved.length }, "asset state restored");
  }

  private async ensureRestored(): Promise<void> {
    if (!this.needRestore) return this.restoring ?? undefined;
    this.needRestore = false;
    this.restoring = this.restoreState().catch((err) => {
      this.needRestore = true;
      throw err;
    });
    return this.restoring;
  }

  /** Evaluates decoded fixes in order (exposed for tests). */
  evaluate(events: TelemetryEvent[]): AlertEvent[] {
    const out: AlertEvent[] = [];
    for (const e of events) out.push(...this.rules.evaluate(e));
    return out;
  }

  async start(): Promise<void> {
    await this.reload(true);
    if (this.opts.stateStore) {
      const pruned = await this.opts.stateStore.prune(Date.now() - (this.opts.stateTtlMs ?? 7 * 86_400_000));
      if (pruned > 0) this.opts.log?.info({ pruned }, "forgot assets not seen for a week");
      this.consumer.on(this.consumer.events.GROUP_JOIN, () => (this.needRestore = true));
    }
    await this.producer.connect();
    await this.consumer.connect();
    if (this.opts.exitOnCrash) exitOnConsumerCrash(this.consumer, "alert-engine");
    await this.consumer.subscribe({ topic: Topics.TelemetryRaw, fromBeginning: this.opts.fromBeginning ?? false });
    this.timer = setInterval(() => {
      this.reload().catch((err) => this.opts.log?.warn({ err: String(err) }, "geofence reload failed"));
    }, this.opts.reloadMs ?? 2000);
    await this.consumer.run({
      partitionsConsumedConcurrently: this.opts.partitionsConsumedConcurrently ?? 6,
      eachBatchAutoResolve: false,
      eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }) => {
        if (!isRunning() || isStale() || batch.messages.length === 0) return;
        // A database outage (a restart, a failover) is waited out, keeping the
        // partitions; nothing is committed until the batch's alerts are stored.
        const retry = {
          heartbeat,
          stillWanted: () => isRunning() && !isStale(),
          onRetry: (e: unknown, attempt: number, waitMs: number) => {
            if (attempt === 1 || attempt % 10 === 0)
              this.opts.log?.warn({ err: (e as Error).message, attempt, waitMs, partition: batch.partition }, "database unavailable; retrying the batch");
          },
        };
        await retryTransient(() => this.ensureRestored(), retry);
        const events: TelemetryEvent[] = [];
        for (const m of batch.messages) {
          const r = decodeTelemetryMessage(m.value);
          if (r.ok) events.push(r.event); // the writer dead-letters bad messages
        }
        const keys = new Set(events.map(assetKey));
        const before = this.rules.snapshot(keys);
        const alerts = this.evaluate(events);
        try {
          if (alerts.length > 0) {
            const stored = await retryTransient(() => this.opts.store.insertAlerts(alerts), retry);
            this.stats.stored += stored;
            await this.producer.send({
              topic: Topics.Alerts,
              acks: -1,
              messages: alerts.map((a) => ({ key: a.asset_key, value: JSON.stringify(a) })),
            });
            this.opts.onAlerts?.(alerts);
          }
          // After the alerts are stored and published, before the offset: a crash
          // before this re-evaluates the batch (same alert ids, stored once); after
          // it, the fixes are older than the saved state and change nothing.
          const state = this.opts.stateStore;
          if (state) await retryTransient(() => state.save(this.rules.snapshot(keys)), retry);
        } catch (err) {
          // The batch will be evaluated again (here or wherever its partition goes):
          // put its assets back as they were, or its alerts would be lost.
          this.rules.rewind(keys, before);
          throw err;
        }
        resolveOffset(batch.lastOffset());
        await commitOffsetsIfNecessary();
        await heartbeat();
        this.stats.fixes += events.length;
        this.stats.alerts += alerts.length;
      },
    });
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.consumer.disconnect();
    await this.producer.disconnect();
  }
}
