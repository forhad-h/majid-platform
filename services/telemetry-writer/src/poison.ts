import type { TelemetryEvent } from "@majid/contracts";
import type { KafkaMessage } from "@majid/kafka";
import type { InvalidMessage } from "./decode.ts";
import type { WriteResult } from "./repository.ts";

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

export interface Writer {
  write(events: TelemetryEvent[]): Promise<WriteResult>;
}

const empty = (): WriteResult => ({ received: 0, inserted: 0, duplicates: 0, assetsUpserted: 0 });

/**
 * Writes a batch. If the database rejects it for a reason a retry won't fix (bad
 * data, a constraint), writes the events one by one and returns the ones it still
 * rejects as poison, with a `db:` error, so the caller can dead-letter them and
 * move on instead of retrying the same batch forever. Transient errors propagate.
 */
export async function writeIsolatingPoison(
  writer: Writer,
  events: TelemetryEvent[],
  messages: KafkaMessage[],
): Promise<{ result: WriteResult; poison: InvalidMessage[] }> {
  if (events.length === 0) return { result: empty(), poison: [] };
  try {
    return { result: await writer.write(events), poison: [] };
  } catch (e) {
    if (isTransientDbError(e)) throw e;
  }
  const result = empty();
  const poison: InvalidMessage[] = [];
  for (let i = 0; i < events.length; i++) {
    try {
      const r = await writer.write([events[i]!]);
      result.received += r.received;
      result.inserted += r.inserted;
      result.duplicates += r.duplicates;
      result.assetsUpserted += r.assetsUpserted;
    } catch (e) {
      if (isTransientDbError(e)) throw e;
      poison.push({ message: messages[i]!, error: `db: ${(e as Error).message}` });
    }
  }
  return { result, poison };
}
