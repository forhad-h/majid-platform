import { assetKey, encodeTelemetryMessage, Topics } from "@majid/contracts";
import type { Producer } from "@majid/kafka";
import { RateLimitedError, type StatesSource } from "./client.ts";
import { mapStates } from "./opensky.ts";

export interface PollerLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

export interface PollerOptions {
  source: StatesSource;
  producer: Pick<Producer, "send">;
  intervalMs: number;
  assetSource?: string;
  log?: PollerLogger;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  maxBackoffMs?: number;
}

export interface TickResult {
  fetched: number;
  produced: number;
}

export const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

/** Polls OpenSky (or a fixture) and produces one telemetry event per positioned aircraft. */
export class OpenSkyPoller {
  private failures = 0;

  constructor(private readonly opts: PollerOptions) {}

  async tick(): Promise<TickResult> {
    const resp = await this.opts.source.fetchStates();
    const events = mapStates(resp, this.opts.assetSource ?? "opensky");
    if (events.length > 0) {
      await this.opts.producer.send({
        topic: Topics.TelemetryRaw,
        messages: events.map((e) => ({ key: assetKey(e), value: encodeTelemetryMessage(e) })),
      });
    }
    return { fetched: resp.states?.length ?? 0, produced: events.length };
  }

  /** Delay before the next poll after a tick that threw. */
  delayAfterError(err: unknown): number {
    if (err instanceof RateLimitedError) return err.retryAfterSeconds * 1000;
    this.failures += 1;
    const backoff = this.opts.intervalMs * 2 ** Math.min(this.failures - 1, 6);
    return Math.min(backoff, this.opts.maxBackoffMs ?? 30 * 60_000);
  }

  async run(signal: AbortSignal): Promise<void> {
    const sleep = this.opts.sleep ?? abortableSleep;
    while (!signal.aborted) {
      let delay = this.opts.intervalMs;
      try {
        const r = await this.tick();
        this.failures = 0;
        this.opts.log?.info(r, "poll");
      } catch (err) {
        delay = this.delayAfterError(err);
        this.opts.log?.warn({ err: String(err), retryInMs: delay }, "poll failed");
      }
      await sleep(delay, signal);
    }
  }
}
