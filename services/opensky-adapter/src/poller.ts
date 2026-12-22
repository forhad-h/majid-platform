import { assetKey, encodeTelemetryMessage, Topics, type TelemetryEncoder } from "@majid/contracts";
import type { Producer } from "@majid/kafka";
import {
  abortableSleep,
  nextPollDelayMs,
  OpenSkyRateLimitedError,
  statesToPositionEvents,
  type StatesResponse,
} from "bayt-al-hikma/opensky";

/** Where states come from: the shared OpenSky client, or a replayed fixture. */
export interface StatesSource {
  fetchStates(): Promise<StatesResponse> | StatesResponse;
}

export interface PollerLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

export interface PollerOptions {
  source: StatesSource;
  producer: Pick<Producer, "send">;
  /** Kafka value encoding; v1 JSON unless main passes the registered Protobuf encoder. */
  encode?: TelemetryEncoder;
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

/** Polls OpenSky (or a fixture) and produces one telemetry event per positioned aircraft. */
export class OpenSkyPoller {
  private failures = 0;

  constructor(private readonly opts: PollerOptions) {}

  async tick(): Promise<TickResult> {
    const resp = await this.opts.source.fetchStates();
    // Geometric altitude, falling back to barometric, as Ibn Majid has stored since plan 01.
    const events = statesToPositionEvents(resp, { source: this.opts.assetSource ?? "opensky", altitude: "geo" });
    if (events.length > 0) {
      const encode = this.opts.encode ?? encodeTelemetryMessage;
      await this.opts.producer.send({
        topic: Topics.TelemetryRaw,
        messages: events.map((e) => ({ key: assetKey(e), value: encode(e) })),
      });
    }
    return { fetched: resp.states?.length ?? 0, produced: events.length };
  }

  /** Delay before the next poll after a tick that threw. */
  delayAfterError(err: unknown): number {
    const rateLimited = err instanceof OpenSkyRateLimitedError;
    if (!rateLimited) this.failures += 1;
    return nextPollDelayMs({
      intervalMs: this.opts.intervalMs,
      failures: this.failures,
      rateLimited,
      retryAfterMs: rateLimited && err.retryAfterSeconds != null ? err.retryAfterSeconds * 1000 : null,
      maxBackoffMs: this.opts.maxBackoffMs ?? 30 * 60_000,
    });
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
