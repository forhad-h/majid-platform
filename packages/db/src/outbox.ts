import type pg from "pg";
import type { OutboxRecord, OutboxStore } from "bayt-al-hikma/outbox";
import { injectTraceContext } from "bayt-al-hikma/telemetry";

/** Anything that runs a query: a pool, or a client inside a transaction. */
export type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;

/** An event to publish once the surrounding transaction commits. */
export interface OutboxMessage {
  topic: string;
  key?: string | null;
  /** Objects are written as JSON; strings as they are. */
  payload: unknown;
  headers?: Record<string, string>;
}

/** Runs `fn` in one transaction on its own client; rolls back if it throws. */
export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Adds events to the outbox. Call it with the client of the transaction that makes
 * the change, so the change and its events commit, or roll back, together.
 */
export async function enqueueOutbox(db: Queryable, messages: readonly OutboxMessage[]): Promise<void> {
  if (messages.length === 0) return;
  await db.query(
    `INSERT INTO outbox (topic, msg_key, payload, headers)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::jsonb[])`,
    [
      messages.map((m) => m.topic),
      messages.map((m) => m.key ?? null),
      messages.map((m) => (typeof m.payload === "string" ? m.payload : JSON.stringify(m.payload))),
      // The active trace (say, the API request that changed a geofence) rides along,
      // so consumers of the event continue it.
      messages.map((m) => {
        const headers = { ...m.headers };
        injectTraceContext(headers);
        return JSON.stringify(headers);
      }),
    ],
  );
}

interface OutboxRow {
  id: string;
  topic: string;
  msg_key: string | null;
  payload: string;
  headers: Record<string, string>;
}

/** The outbox table, as the shared relay reads it. */
export class PgOutboxStore implements OutboxStore {
  constructor(private readonly db: Queryable) {}

  async pending(limit: number): Promise<OutboxRecord[]> {
    const r = await this.db.query<OutboxRow>(
      `SELECT id::text AS id, topic, msg_key, payload, headers FROM outbox
       WHERE published_at IS NULL ORDER BY outbox.id LIMIT $1`,
      [limit],
    );
    return r.rows.map((row) => ({
      id: row.id,
      topic: row.topic,
      key: row.msg_key,
      payload: row.payload,
      headers: row.headers,
    }));
  }

  async markPublished(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.db.query("UPDATE outbox SET published_at = NOW() WHERE id = ANY($1::bigint[]) AND published_at IS NULL", [ids]);
  }

  async unpublishedCount(): Promise<number> {
    const r = await this.db.query<{ n: string }>("SELECT count(*)::text AS n FROM outbox WHERE published_at IS NULL");
    return Number(r.rows[0]!.n);
  }
}

/** The shape of every event on `state.changes`. */
export interface StateChange<T = unknown> {
  type: string;
  entity_id: string;
  at: string;
  data: T;
}

export function stateChange<T>(topic: string, type: string, entityId: string, data: T, now = new Date()): OutboxMessage {
  const change: StateChange<T> = {
    type,
    entity_id: entityId,
    at: now.toISOString(),
    data,
  };
  return {
    topic,
    key: entityId,
    payload: change,
    headers: { "x-event-type": type },
  };
}
