import { assetKey, encodeTelemetryMessage, Topics, type TelemetryEncoder, type TelemetryEvent } from "@majid/contracts";
import type { Message, Producer } from "@majid/kafka";
import { fleetMessageToEvent } from "./payload.ts";

/** Acknowledges one MQTT message to the broker (PUBACK for QoS 1). */
export type Ack = () => void;

export interface BridgeLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface BridgeOptions {
  producer: Pick<Producer, "sendBatch">;
  encode?: TelemetryEncoder;
  /** `source` on the events (default `fleet-mqtt`). */
  source?: string;
  /** Flush when this many messages are waiting (default 500). */
  maxBatch?: number;
  /** Flush at least this often while messages wait (default 25 ms). */
  flushMs?: number;
  /** Wait before retrying a failed Kafka send (default 1 s). */
  retryMs?: number;
  log?: BridgeLogger;
  now?: () => Date;
  /** Per-fix checks (device revoked, signature): null to pass, else the reason for the dead-letter topic. */
  verify?: (event: TelemetryEvent) => Promise<string | null>;
}

interface Pending {
  readonly raw: Message;
  readonly dlq: boolean;
  readonly ack: Ack;
}

export interface BridgeStats {
  received: number;
  produced: number;
  deadLettered: number;
  failedFlushes: number;
}

/**
 * Moves fleet fixes from MQTT to `telemetry.raw` in batches (up to `maxBatch`
 * messages or `flushMs`, whichever comes first). Each message's `ack` runs once
 * Kafka has it, and a failed send keeps the batch and retries it, so nothing is
 * dropped while the process lives. Bad messages go to `telemetry.dlq` with the
 * reason. A redelivered fix is a duplicate the writer already ignores.
 */
export class MqttBridge {
  readonly stats: BridgeStats = { received: 0, produced: 0, deadLettered: 0, failedFlushes: 0 };
  /** In arrival order; a fix still being checked is a promise of its entry. */
  private queue: (Pending | Promise<Pending>)[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private stopped = false;
  private readonly encode: TelemetryEncoder;
  private readonly source: string;
  private readonly maxBatch: number;
  private readonly flushMs: number;
  private readonly retryMs: number;

  constructor(private readonly opts: BridgeOptions) {
    this.encode = opts.encode ?? encodeTelemetryMessage;
    this.source = opts.source ?? "fleet-mqtt";
    this.maxBatch = opts.maxBatch ?? 500;
    this.flushMs = opts.flushMs ?? 25;
    this.retryMs = opts.retryMs ?? 1000;
  }

  /** Takes one MQTT message; `ack` runs once it is safely in Kafka. */
  handle(topic: string, payload: Buffer, ack: Ack): void {
    this.stats.received += 1;
    const r = fleetMessageToEvent(topic, payload, { source: this.source, receivedAt: (this.opts.now ?? (() => new Date()))() });
    const dead = (error: string): Pending => ({
      raw: { key: topic.slice(0, 256), value: payload, headers: { "x-error": error.slice(0, 1000), "x-source-topic": topic.slice(0, 256) } },
      dlq: true,
      ack,
    });
    if (!r.ok) {
      this.queue.push(dead(r.error));
    } else {
      const event = r.event;
      const good: Pending = { raw: { key: assetKey(event), value: this.encode(event) }, dlq: false, ack };
      this.queue.push(
        this.opts.verify
          ? this.opts.verify(event).then(
              (refused) => (refused ? dead(refused) : good),
              (err: unknown) => dead(`could not check the fix: ${String(err)}`),
            )
          : good,
      );
    }
    if (this.queue.length >= this.maxBatch) void this.flush();
    else this.schedule(this.flushMs);
  }

  private schedule(ms: number): void {
    if (this.timer !== null || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, ms);
  }

  /** Sends what is waiting. Concurrent calls share one send at a time. */
  async flush(): Promise<void> {
    while (this.flushing) await this.flushing;
    if (this.queue.length === 0) return;
    // Fixes still being checked hold up the batch, so the order stays as received.
    const taken = this.queue.splice(0, this.maxBatch);
    let sent = false;
    this.flushing = Promise.all(taken)
      .then((batch) => this.send(batch))
      .then((ok) => void (sent = ok))
      .finally(() => (this.flushing = null));
    await this.flushing;
    if (!sent) return; // retried on a timer
    if (this.queue.length >= this.maxBatch) void this.flush();
    else if (this.queue.length > 0) this.schedule(this.flushMs);
  }

  private async send(batch: Pending[]): Promise<boolean> {
    const good = batch.filter((p) => !p.dlq).map((p) => p.raw);
    const bad = batch.filter((p) => p.dlq).map((p) => p.raw);
    try {
      const topicMessages = [];
      if (good.length > 0) topicMessages.push({ topic: Topics.TelemetryRaw, messages: good });
      if (bad.length > 0) topicMessages.push({ topic: Topics.TelemetryDlq, messages: bad });
      await this.opts.producer.sendBatch({ topicMessages, acks: -1 });
    } catch (err) {
      // Not acknowledged, so nothing is lost: put the batch back and try again.
      this.stats.failedFlushes += 1;
      this.opts.log?.error({ err: String(err), messages: batch.length }, "kafka send failed, retrying");
      this.queue.unshift(...batch);
      this.schedule(this.retryMs);
      return false;
    }
    this.stats.produced += good.length;
    this.stats.deadLettered += bad.length;
    for (const p of batch) p.ack();
    return true;
  }

  /** Flushes what is waiting and stops scheduling. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // One attempt: anything still unacknowledged is redelivered by the broker.
    if (this.queue.length > 0 || this.flushing) await this.flush().catch(() => undefined);
  }
}
