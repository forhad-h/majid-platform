/**
 * Versions of records every region may change (geofences, devices): see
 * db/migrations/0010_entity_versions.sql and ADR 0016. A change made here gets a
 * version newer than any this region holds for the record, so the other regions
 * take it; a change copied from another region is applied only when it is newer
 * than what this region last made or applied (`supersedes` from
 * bayt-al-hikma/failover: last writer wins, ties to the larger region name).
 *
 * Records whose changes name the fields they touched (geofences) also keep a
 * version per field, and a copied change takes only the fields it changed more
 * recently (`mergeFieldVersions`), so changes to different fields made in two
 * regions at once both survive.
 */
import { mergeFieldVersions, newestVersion, supersedes, type ChangeVersion, type FieldVersions } from "bayt-al-hikma/failover";
import type { Queryable } from "./outbox.ts";

/** The topic whose events carry versioned record changes. */
export const REPLICATED_TOPIC = "state.changes";

interface VersionRow {
  changed_at: Date;
  origin: string;
  deleted: boolean;
  field_versions: FieldVersions;
}

interface Held {
  version: ChangeVersion;
  deleted: boolean;
  fields: FieldVersions;
}

async function lockAndRead(db: Queryable, entityId: string): Promise<Held | null> {
  // One change per record at a time, whichever path it takes (local write or copy).
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`entity:${entityId}`]);
  const r = await db.query<VersionRow>("SELECT changed_at, origin, deleted, field_versions FROM entity_versions WHERE entity_id = $1", [entityId]);
  const row = r.rows[0];
  return row ? { version: { at: row.changed_at, origin: row.origin }, deleted: row.deleted, fields: row.field_versions ?? {} } : null;
}

async function store(db: Queryable, entityId: string, at: Date, origin: string, deleted: boolean, fields: FieldVersions = {}): Promise<void> {
  await db.query(
    `INSERT INTO entity_versions (entity_id, changed_at, origin, deleted, field_versions) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (entity_id) DO UPDATE SET changed_at = EXCLUDED.changed_at, origin = EXCLUDED.origin, deleted = EXCLUDED.deleted,
       field_versions = EXCLUDED.field_versions`,
    [entityId, at, origin, deleted, JSON.stringify(fields)],
  );
}

const asDate = (at: ChangeVersion["at"]) => (at instanceof Date ? at : new Date(at));
/** Field versions as they travel in events: ISO times. */
function wire(fields: FieldVersions): FieldVersions {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { at: asDate(v.at).toISOString(), origin: v.origin }]));
}

/**
 * Records a change made in this region (inside its transaction) and returns its
 * version: now, or 1 ms after the newest version held for the record if a clock
 * behind another region's would make it look older. With `fields`, those fields
 * get this version, and the record's field versions are returned for the event.
 */
export async function recordLocalChange(
  db: Queryable,
  entityId: string,
  origin: string,
  deleted: boolean,
  now = new Date(),
  fields?: readonly string[],
): Promise<{ at: Date; fieldVersions?: FieldVersions }> {
  const current = await lockAndRead(db, entityId);
  let at = now;
  if (current && !supersedes({ at, origin }, current.version)) at = new Date(asDate(current.version.at).getTime() + 1);
  // A record coming back after a delete starts its field versions afresh.
  const held = current && !current.deleted ? current.fields : {};
  const merged: FieldVersions = { ...held };
  for (const f of fields ?? []) merged[f] = { at, origin };
  await store(db, entityId, at, origin, deleted, deleted ? held : merged);
  return fields && !deleted ? { at, fieldVersions: wire(merged) } : { at };
}

/**
 * For a change copied from another region (inside the transaction that applies it):
 * true, and the version recorded, when it is newer than what this region holds;
 * false when it is older or the same, and must be dropped.
 */
export async function claimRemoteChange(db: Queryable, entityId: string, version: ChangeVersion, deleted: boolean): Promise<boolean> {
  const current = await lockAndRead(db, entityId);
  if (!supersedes(version, current?.version)) return false;
  await store(db, entityId, asDate(version.at), version.origin, deleted, deleted ? (current?.fields ?? {}) : {});
  return true;
}

/**
 * For a copied change that carries field versions (inside the transaction that
 * applies it): which of its fields to take. `"all"` when this region doesn't hold
 * the record, or holds only a tombstone older than the change (the record comes
 * back whole); the fields it changed more recently than this region did when it
 * holds the record (possibly none: nothing to apply); null when this region's
 * tombstone is newer, and the change must be dropped. Fields this region never
 * versioned count as the record's own version.
 */
export async function claimRemoteFields(db: Queryable, entityId: string, version: ChangeVersion, incoming: FieldVersions): Promise<string[] | "all" | null> {
  const current = await lockAndRead(db, entityId);
  const newest = newestVersion(incoming) ?? version;
  if (!current || current.deleted) {
    if (current && !supersedes(newest, current.version)) return null;
    await store(db, entityId, asDate(newest.at), newest.origin, false, incoming);
    return "all";
  }
  const { take, versions } = mergeFieldVersions(current.fields, incoming, current.version);
  if (take.length === 0) return [];
  const top = newestVersion(versions)!;
  const record = supersedes(top, current.version) ? top : current.version;
  await store(db, entityId, asDate(record.at), record.origin, false, versions);
  return take;
}

/** This region's name for versions (empty with one region). */
export function localRegion(env: NodeJS.ProcessEnv = process.env): string {
  return env.MAJID_REGION?.trim() ?? "";
}

/** What applying a copied change did. */
export type RemoteApplyResult = "applied" | "stale";

/** A copied change that can't be applied here (it would break a rule this region keeps); logged and skipped. */
export class ReplicationConflict extends Error {}
