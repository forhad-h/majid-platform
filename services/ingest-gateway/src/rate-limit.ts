/** Per-client request limits: a fixed one-second window per client. */
export interface RateLimiter {
  /** Counts one request; `allowed` false means over the limit for this second. */
  hit(client: string, perSecond: number): Promise<{ allowed: boolean; retryAfterS: number }>;
}

export class MemoryRateLimiter implements RateLimiter {
  private window = 0;
  private counts = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  async hit(client: string, perSecond: number) {
    const second = Math.floor(this.now() / 1000);
    if (second !== this.window) {
      this.window = second;
      this.counts = new Map();
    }
    const n = (this.counts.get(client) ?? 0) + 1;
    this.counts.set(client, n);
    return { allowed: n <= perSecond, retryAfterS: 1 };
  }
}

export interface RedisCounter {
  incr(key: string): Promise<number>;
  pexpire(key: string, ms: number): Promise<number>;
}

/** Shared by every gateway replica, so the limit holds per device, not per replica. */
export class RedisRateLimiter implements RateLimiter {
  constructor(
    private readonly redis: RedisCounter,
    private readonly prefix = "rl:",
    private readonly now: () => number = Date.now,
  ) {}

  async hit(client: string, perSecond: number) {
    const key = `${this.prefix}${client}:${Math.floor(this.now() / 1000)}`;
    const n = await this.redis.incr(key);
    if (n === 1) await this.redis.pexpire(key, 2000);
    return { allowed: n <= perSecond, retryAfterS: 1 };
  }
}
