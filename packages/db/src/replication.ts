/**
 * Versions of records every region may change (geofences, devices): see
 * db/migrations/0010_entity_versions.sql and ADR 0016. A change made here gets a
 * version newer than any this region holds for the record, so the other regions
 * take it; a change copied from another region is applied only when it is newer
 * than what this region last made or applied (`supersedes` from
 * bayt-al-hikma/failover: last writer wins, ties to the larger region name).
 */
import { supersedes, type ChangeVersion } from "bayt-al-hikma/failover";
import type { Queryable } from "./outbox.ts";

/** The topic whose events carry versioned record changes. */
export const REPLICATED_TOPIC = "state.changes";

interface VersionRow {
  changed_at: Date;
  origin: string;
}

async function lockAndRead(db: Queryable, entityId: string): Promise<ChangeVersion | null> {
  // One change per record at a time, whichever path it takes (local write or copy).
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`entity:${entityId}`]);
  const r = await db.query<VersionRow>("SELECT changed_at, origin FROM entity_versions WHERE entity_id = $1", [entityId]);
  const row = r.rows[0];
  return row ? { at: row.changed_at, origin: row.origin } : null;
}

async function store(db: Queryable, entityId: string, at: Date, origin: string, deleted: boolean): Promise<void> {
  await db.query(
    `INSERT INTO entity_versions (entity_id, changed_at, origin, deleted) VALUES ($1, $2, $3, $4)
     ON CONFLICT (entity_id) DO UPDATE SET changed_at = EXCLUDED.changed_at, origin = EXCLUDED.origin, deleted = EXCLUDED.deleted`,
    [entityId, at, origin, deleted],
  );
}

/**
 * Records a change made in this region (inside its transaction) and returns its
 * version: now, or 1 ms after the newest version held for the record if a clock
 * behind another region's would make it look older.
 */
export async function recordLocalChange(db: Queryable, entityId: string, origin: string, deleted: boolean, now = new Date()): Promise<Date> {
  const current = await lockAndRead(db, entityId);
  let at = now;
  if (current && !supersedes({ at, origin }, current)) at = new Date(new Date(current.at).getTime() + 1);
  await store(db, entityId, at, origin, deleted);
  return at;
}

/**
 * For a change copied from another region (inside the transaction that applies it):
 * true, and the version recorded, when it is newer than what this region holds;
 * false when it is older or the same, and must be dropped.
 */
export async function claimRemoteChange(db: Queryable, entityId: string, version: ChangeVersion, deleted: boolean): Promise<boolean> {
  const current = await lockAndRead(db, entityId);
  if (!supersedes(version, current)) return false;
  await store(db, entityId, new Date(version.at), version.origin, deleted);
  return true;
}

/** This region's name for versions (empty with one region). */
export function localRegion(env: NodeJS.ProcessEnv = process.env): string {
  return env.MAJID_REGION?.trim() ?? "";
}

/** What applying a copied change did. */
export type RemoteApplyResult = "applied" | "stale";

/** A copied change that can't be applied here (it would break a rule this region keeps); logged and skipped. */
export class ReplicationConflict extends Error {}
