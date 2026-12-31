/** Connection, shutdown, resource and lock-conflict errors: retry the batch, don't blame a message. */
const TRANSIENT_SQLSTATE = /^(08|53|57|58|40001|40P01|55P03)/;
const TRANSIENT_NODE = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN"]);

export function isTransientDbError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code !== "string") {
    // No SQLSTATE: a client-side failure such as "Connection terminated". Treat as transient.
    return true;
  }
  return TRANSIENT_SQLSTATE.test(code) || TRANSIENT_NODE.has(code);
}

/**
 * Runs `write` until it succeeds or fails for a reason a retry won't fix. While the
 * database is unreachable (restarting, failing over), it waits and tries again,
 * calling `heartbeat` so the consumer keeps its partitions, and gives up only when
 * `stillWanted` turns false (shutdown or a rebalance): then the batch is retried by
 * whoever owns it next, from the last committed offset. Nothing is committed before
 * the write succeeds, so no fix is lost either way.
 *
 * `isTransient` says which errors to wait out (database connection and lock
 * errors by default); `heartbeatEveryMs` also heartbeats while one attempt runs,
 * for writes that can hang until a timeout (a store that vanished mid-request).
 */
export async function retryTransient<T>(
  write: () => Promise<T>,
  opts: {
    heartbeat: () => Promise<void>;
    stillWanted: () => boolean;
    onRetry?: (error: unknown, attempt: number, waitMs: number) => void;
    maxWaitMs?: number;
    sleep?: (ms: number) => Promise<void>;
    isTransient?: (error: unknown) => boolean;
    heartbeatEveryMs?: number;
  },
): Promise<T> {
  const transient = opts.isTransient ?? isTransientDbError;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxWait = opts.maxWaitMs ?? 5_000;
  for (let attempt = 1; ; attempt++) {
    const beat = opts.heartbeatEveryMs ? setInterval(() => void opts.heartbeat().catch(() => {}), opts.heartbeatEveryMs) : undefined;
    try {
      return await write();
    } catch (e) {
      if (!transient(e) || !opts.stillWanted()) throw e;
      const waitMs = Math.min(maxWait, 250 * 2 ** Math.min(attempt - 1, 10));
      opts.onRetry?.(e, attempt, waitMs);
      await sleep(waitMs);
      await opts.heartbeat().catch(() => {});
      if (!opts.stillWanted()) throw e;
    } finally {
      if (beat) clearInterval(beat);
    }
  }
}
