import { decodeTelemetryMessage, Topics, type TelemetryEvent } from "@majid/contracts";
import type { AlertEvent } from "@majid/geofences";
import type { Consumer, Kafka, Producer } from "@majid/kafka";
import { RuleEngine, type GeofenceSet, type SuddenStopRule } from "./rules.ts";

/** Where geofences come from and alerts go (PgGeofenceStore in production). */
export interface AlertStore {
  indexed(): Promise<GeofenceSet & { version: string }>;
  version(): Promise<string>;
  insertAlerts(alerts: readonly AlertEvent[]): Promise<number>;
}

export interface AlertEngineOptions {
  kafka: Kafka;
  store: AlertStore;
  groupId?: string;
  fromBeginning?: boolean;
  /** How often to look for changed geofences (default 2 s). */
  reloadMs?: number;
  suddenStop?: SuddenStopRule | null;
  partitionsConsumedConcurrently?: number;
  onAlerts?: (alerts: AlertEvent[]) => void;
  log?: { info(o: object, m?: string): void; warn(o: object, m?: string): void };
}

export interface AlertEngineStats {
  fixes: number;
  alerts: number;
  stored: number;
  geofences: number;
  reloads: number;
}

/**
 * The stream processor: a consumer group of its own on `telemetry.raw`. Each batch
 * is evaluated in order, its alerts are stored (once each) and published to the
 * `alerts` topic, and only then is the batch's offset committed, so a crash
 * re-evaluates fixes rather than losing alerts.
 */
export class AlertEngine {
  readonly stats: AlertEngineStats = { fixes: 0, alerts: 0, stored: 0, geofences: 0, reloads: 0 };
  private readonly consumer: Consumer;
  private readonly producer: Producer;
  private rules!: RuleEngine;
  private version = "";
  private timer: NodeJS.Timeout | null = null;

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

  /** Evaluates decoded fixes in order (exposed for tests). */
  evaluate(events: TelemetryEvent[]): AlertEvent[] {
    const out: AlertEvent[] = [];
    for (const e of events) out.push(...this.rules.evaluate(e));
    return out;
  }

  async start(): Promise<void> {
    await this.reload(true);
    await this.producer.connect();
    await this.consumer.connect();
    await this.consumer.subscribe({ topic: Topics.TelemetryRaw, fromBeginning: this.opts.fromBeginning ?? false });
    this.timer = setInterval(() => {
      this.reload().catch((err) => this.opts.log?.warn({ err: String(err) }, "geofence reload failed"));
    }, this.opts.reloadMs ?? 2000);
    await this.consumer.run({
      partitionsConsumedConcurrently: this.opts.partitionsConsumedConcurrently ?? 6,
      eachBatchAutoResolve: false,
      eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }) => {
        if (!isRunning() || isStale() || batch.messages.length === 0) return;
        const events: TelemetryEvent[] = [];
        for (const m of batch.messages) {
          const r = decodeTelemetryMessage(m.value);
          if (r.ok) events.push(r.event); // the writer dead-letters bad messages
        }
        const alerts = this.evaluate(events);
        if (alerts.length > 0) {
          const stored = await this.opts.store.insertAlerts(alerts);
          this.stats.stored += stored;
          await this.producer.send({
            topic: Topics.Alerts,
            acks: -1,
            messages: alerts.map((a) => ({ key: a.asset_key, value: JSON.stringify(a) })),
          });
          this.opts.onAlerts?.(alerts);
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
