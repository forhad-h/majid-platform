export interface StoredResponse {
  status: number;
  body: unknown;
}

interface Entry {
  hash: string;
  expiresAt: number;
  result: Promise<StoredResponse>;
}

/**
 * Remembers the response to each `Idempotency-Key` for a TTL, so a client that
 * retries a request (lost response, timeout) gets the first answer back instead of
 * publishing the same telemetry twice.
 *
 * In-memory and per-instance for now; the Phase 2 Redis plan swaps this for a shared
 * store with the same interface so any gateway replica can answer a retry.
 */
export interface IdempotencyStore {
  lookup(key: string): { hash: string; result: Promise<StoredResponse> } | undefined;
  remember(key: string, hash: string, result: Promise<StoredResponse>): void;
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 100_000,
    private readonly now: () => number = Date.now,
  ) {}

  lookup(key: string) {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return { hash: e.hash, result: e.result };
  }

  remember(key: string, hash: string, result: Promise<StoredResponse>): void {
    if (this.entries.size >= this.maxEntries) this.evict();
    const entry: Entry = { hash, expiresAt: this.now() + this.ttlMs, result };
    this.entries.set(key, entry);
    // Server-side failures are not final: forget them so the client's retry runs again.
    result.then(
      (r) => {
        if (r.status >= 500 && this.entries.get(key) === entry) this.entries.delete(key);
      },
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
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
