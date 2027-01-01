import type pg from "pg";
import type { OutboxRecord, OutboxStore } from "bayt-al-hikma/outbox";
import { injectTraceContext } from "bayt-al-hikma/telemetry";
import { localRegion, recordLocalChange, REPLICATED_TOPIC } from "./replication.ts";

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

/**
 * Runs `fn` in one transaction on its own client; rolls back if it throws. A
 * transaction Postgres ends to break a deadlock or a serialization conflict
 * (40P01, 40001) is run again from the start, up to `attempts` times in all:
 * two writers touching the same rows in a different order (a change made here
 * and the same change arriving from another region at once) is not an error for
 * the caller. `fn` must only work in the database, so running it again is safe.
 */
export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>, attempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      const code = (e as { code?: unknown } | null)?.code;
      if (attempt >= attempts || (code !== "40P01" && code !== "40001")) throw e;
    } finally {
      client.release();
    }
    // A short, random pause, so the two don't meet again at once.
    await new Promise((r) => setTimeout(r, 20 * attempt + Math.random() * 50));
  }
}

/**
 * Adds events to the outbox. Call it with the client of the transaction that makes
 * the change, so the change and its events commit, or roll back, together.
 */
export async function enqueueOutbox(db: Queryable, messages: readonly OutboxMessage[]): Promise<void> {
  if (messages.length === 0) return;
  messages = await Promise.all(messages.map((m) => versioned(db, m)));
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
  /** The change's version: when it was made... */
  at: string;
  /** ...and by which region (empty with one region). Other regions apply it when it is newer. */
  region?: string;
  data: T;
  /**
   * Set by the writer: the fields this change touched (names of the record's flat
   * fields). Replaced before the event goes out by `field_versions`.
   */
  changed?: string[];
  /** The version of the last change to each field, for records merged field by field. */
  field_versions?: Record<string, { at: string; origin: string }>;
}

/**
 * A record change on `state.changes` gets its version here, in the writing
 * transaction: the event says when and where it was made, and this region
 * remembers it, so a stale copy from another region is not applied over it.
 */
async function versioned(db: Queryable, m: OutboxMessage): Promise<OutboxMessage> {
  const change = m.payload as Partial<StateChange> | null;
  if (m.topic !== REPLICATED_TOPIC || !change || typeof change !== "object" || typeof change.entity_id !== "string" || typeof change.type !== "string") return m;
  const region = localRegion();
  const { changed, ...rest } = change;
  const { at, fieldVersions } = await recordLocalChange(
    db,
    change.entity_id,
    region,
    change.type.endsWith(".deleted"),
    change.at ? new Date(change.at) : new Date(),
    changed,
  );
  return { ...m, payload: { ...rest, at: at.toISOString(), region, ...(fieldVersions ? { field_versions: fieldVersions } : {}) } };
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
