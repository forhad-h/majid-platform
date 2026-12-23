export interface StoredResponse {
  status: number;
  body: unknown;
}

/** What the store knows about an Idempotency-Key. */
export type KeyState =
  | { readonly state: "claimed" }
  | { readonly state: "pending"; readonly hash: string }
  | { readonly state: "done"; readonly hash: string; readonly response: StoredResponse };

/**
 * Remembers the response to each `Idempotency-Key` for a TTL, so a client that
 * retries a request (lost response, timeout) gets the first answer back instead of
 * publishing the same telemetry twice.
 *
 * `claim` is atomic: exactly one caller gets `claimed` and runs the request; the
 * others see it `pending` (and wait) or `done` (and replay it). With the Redis
 * store that holds across gateway replicas. A request that failed on the server
 * (5xx) is released, so the client's retry runs again.
 */
export interface IdempotencyStore {
  claim(key: string, hash: string): Promise<KeyState>;
  get(key: string): Promise<KeyState | undefined>;
  complete(key: string, hash: string, response: StoredResponse): Promise<void>;
  release(key: string): Promise<void>;
}

interface Entry {
  hash: string;
  expiresAt: number;
  response?: StoredResponse;
}

/** One gateway process's memory: fine for a single replica and for tests. */
export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 100_000,
    private readonly now: () => number = Date.now,
    /** How long a claim may stay pending before another request may take it over. */
    private readonly pendingTtlMs = 30_000,
  ) {}

  private live(key: string): Entry | undefined {
    const e = this.entries.get(key);
    if (e && e.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return e;
  }

  private state(e: Entry): KeyState {
    return e.response ? { state: "done", hash: e.hash, response: e.response } : { state: "pending", hash: e.hash };
  }

  async claim(key: string, hash: string): Promise<KeyState> {
    const e = this.live(key);
    if (e) return this.state(e);
    if (this.entries.size >= this.maxEntries) this.evict();
    this.entries.set(key, { hash, expiresAt: this.now() + this.pendingTtlMs });
    return { state: "claimed" };
  }

  async get(key: string): Promise<KeyState | undefined> {
    const e = this.live(key);
    return e ? this.state(e) : undefined;
  }

  async complete(key: string, hash: string, response: StoredResponse): Promise<void> {
    this.entries.set(key, { hash, response, expiresAt: this.now() + this.ttlMs });
  }

  async release(key: string): Promise<void> {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }

  private evict(): void {
    const now = this.now();
    for (const [k, e] of this.entries) if (e.expiresAt <= now) this.entries.delete(k);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/** The few Redis commands the shared store uses (ioredis fits). */
export interface RedisLike {
  set(key: string, value: string, px: "PX", ms: number, nx: "NX"): Promise<"OK" | null>;
  set(key: string, value: string, px: "PX", ms: number): Promise<"OK" | null>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
}

/**
 * Shared by every gateway replica: a retry that lands on another replica gets the
 * first answer. Keys are `<prefix><key>`; a claim expires after `pendingTtlMs` so a
 * replica that died mid-request doesn't block the key for the full TTL.
 */
export class RedisIdempotencyStore implements IdempotencyStore {
  constructor(
    private readonly redis: RedisLike,
    private readonly ttlMs: number,
    private readonly prefix = "idem:",
    private readonly pendingTtlMs = 30_000,
  ) {}

  private parse(raw: string | null): KeyState | undefined {
    if (raw === null) return undefined;
    const v = JSON.parse(raw) as { h: string; r?: StoredResponse };
    return v.r ? { state: "done", hash: v.h, response: v.r } : { state: "pending", hash: v.h };
  }

  async claim(key: string, hash: string): Promise<KeyState> {
    const k = this.prefix + key;
    for (let attempt = 0; attempt < 3; attempt++) {
      if ((await this.redis.set(k, JSON.stringify({ h: hash }), "PX", this.pendingTtlMs, "NX")) === "OK") return { state: "claimed" };
      const existing = this.parse(await this.redis.get(k));
      if (existing) return existing;
      // Expired or released between the two calls: try to claim again.
    }
    return { state: "pending", hash };
  }

  async get(key: string): Promise<KeyState | undefined> {
    return this.parse(await this.redis.get(this.prefix + key));
  }

  async complete(key: string, hash: string, response: StoredResponse): Promise<void> {
    await this.redis.set(this.prefix + key, JSON.stringify({ h: hash, r: response }), "PX", this.ttlMs);
  }

  async release(key: string): Promise<void> {
    await this.redis.del(this.prefix + key);
  }
}
