import { randomUUID } from "node:crypto";
import { auditHash, verifyAuditChain, type AuditChainCheck, type ChainedAuditRow } from "bayt-al-hikma/audit";
import type { Queryable } from "./outbox.ts";

/** pg_advisory_xact_lock key for audit appends ("majid au" as a 64-bit int). */
export const AUDIT_LOCK_KEY = "7881697823759032693";

export interface AuditEvent {
  /** Who did it: a person, a CLI user (`cli:alice`) or a service. */
  actor: string;
  /** What happened, e.g. `device.revoked`. */
  action: string;
  resourceType: string;
  resourceId: string;
  details?: Record<string, unknown> | null;
}

/** A row's hashed content, exactly as stored and read back. */
export interface AuditRecordRow {
  id: string;
  ts: string;
  actor: string;
  action: string;
  resource_type: string;
  resource_id: string;
  details: Record<string, unknown> | null;
}

export interface AuditRow extends AuditRecordRow {
  seq: string;
  prev_hash: string | null;
  hash: string;
}

/**
 * Appends one event to `audit_log`. Call it with the client of the transaction
 * that makes the change, so the change and its audit row commit together. A
 * transaction-scoped advisory lock serialises appends, so each row chains to the
 * one before it.
 */
export async function appendAudit(client: Queryable, event: AuditEvent, now = new Date()): Promise<AuditRow> {
  await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [AUDIT_LOCK_KEY]);
  const prev = await client.query<{ hash: string }>("SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1");
  const prevHash = prev.rows[0]?.hash ?? null;
  const details = event.details && Object.keys(event.details).length > 0 ? event.details : null;
  const record: AuditRecordRow = {
    id: randomUUID(),
    ts: now.toISOString(),
    actor: event.actor,
    action: event.action,
    resource_type: event.resourceType,
    resource_id: event.resourceId,
    details,
  };
  const hash = await auditHash(prevHash, { ...record });
  const r = await client.query<{ seq: string }>(
    `INSERT INTO audit_log (id, ts, actor, action, resource_type, resource_id, details, prev_hash, hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING seq::text`,
    [
      record.id,
      record.ts,
      record.actor,
      record.action,
      record.resource_type,
      record.resource_id,
      details === null ? null : JSON.stringify(details),
      prevHash,
      hash,
    ],
  );
  return { ...record, seq: r.rows[0]!.seq, prev_hash: prevHash, hash };
}

interface DbRow {
  seq: string;
  id: string;
  ts: Date;
  actor: string;
  action: string;
  resource_type: string;
  resource_id: string;
  details: Record<string, unknown> | null;
  prev_hash: string | null;
  hash: string;
}

const toRow = (r: DbRow): AuditRow => ({
  seq: r.seq,
  id: r.id,
  ts: r.ts.toISOString(),
  actor: r.actor,
  action: r.action,
  resource_type: r.resource_type,
  resource_id: r.resource_id,
  details: r.details,
  prev_hash: r.prev_hash,
  hash: r.hash,
});

// seq is read as text (a BIGINT), so every ORDER BY names the table column, never the alias.
const COLUMNS = "seq::text, id::text, ts, actor, action, resource_type, resource_id, details, prev_hash, hash";

/** The newest audit rows (up to `limit`), oldest first, optionally for one resource. */
export async function listAudit(
  db: Queryable,
  opts: { resourceType?: string; resourceId?: string; limit?: number } = {},
): Promise<AuditRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.resourceType) {
    params.push(opts.resourceType);
    where.push("resource_type = $" + params.length);
  }
  if (opts.resourceId) {
    params.push(opts.resourceId);
    where.push("resource_id = $" + params.length);
  }
  params.push(opts.limit ?? 1000);
  const filter = where.length ? "WHERE " + where.join(" AND ") : "";
  const r = await db.query<DbRow>(
    `SELECT * FROM (SELECT ${COLUMNS} FROM audit_log ${filter} ORDER BY audit_log.seq DESC LIMIT $${params.length}) t ORDER BY t.seq::bigint`,
    params,
  );
  return r.rows.map(toRow);
}

/** Recomputes every hash and link in the whole log, in chain order. */
export async function verifyAuditLog(db: Queryable): Promise<AuditChainCheck> {
  const r = await db.query<DbRow>(`SELECT ${COLUMNS} FROM audit_log ORDER BY audit_log.seq`);
  const rows: ChainedAuditRow[] = r.rows.map((x) => {
    const { seq: _seq, prev_hash, hash, ...record } = toRow(x);
    return { prevHash: prev_hash, hash, record };
  });
  return verifyAuditChain(rows);
}
