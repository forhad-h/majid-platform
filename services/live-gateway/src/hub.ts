import type { Redis } from "ioredis";
import { decodeUpdate, type PositionFix } from "@majid/positions";
import type { LiveSession } from "./session.ts";

/**
 * Fans cache updates out to this process's sessions. Each gateway process has one
 * Redis subscriber, so gateways scale out side by side: every one hears every
 * update and filters it per client.
 */
export class LiveHub {
  readonly sessions = new Set<LiveSession>();
  readonly stats = { messages: 0, fixes: 0, dropped: 0 };

  add(s: LiveSession): void {
    this.sessions.add(s);
  }

  delete(s: LiveSession): void {
    this.sessions.delete(s);
  }

  dispatch(fixes: PositionFix[]): void {
    this.stats.messages += 1;
    this.stats.fixes += fixes.length;
    for (const s of this.sessions) s.onUpdate(fixes);
  }

  /** Raw message from the update channel. */
  dispatchRaw(raw: string): void {
    const m = decodeUpdate(raw);
    if (!m) {
      this.stats.dropped += 1;
      return;
    }
    this.dispatch(m.fixes);
  }

  flushAll(): void {
    for (const s of this.sessions) s.flush();
  }
}

/** Subscribes a dedicated Redis connection to the update channel. */
export async function connectHub(hub: LiveHub, subscriber: Redis, channel: string): Promise<void> {
  subscriber.on("message", (ch: string, raw: string) => {
    if (ch === channel) hub.dispatchRaw(raw);
  });
  await subscriber.subscribe(channel);
}
