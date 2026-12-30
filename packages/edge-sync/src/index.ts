import * as A from "@automerge/automerge";
import { Topics } from "@majid/contracts";
import { appendAudit, enqueueOutbox, stateChange, withTransaction, type Pool, type PoolClient } from "@majid/db";
import { LamportClock, changesSince, decodeChanges, encodeChanges, mergeChanges, stableJson } from "bayt-al-hikma/crdt";
import { actorFor, conflictsIn, newAssetDoc, type AssetStateDoc } from "./doc.ts";

export * from "./doc.ts";

/** What an edge sends: its Lamport time, its heads and the changes the server may lack. */
export interface SyncRequest {
  lamport: number;
  heads: string[];
  changes: string[];
}

/** What the server answers: its Lamport time and heads, and the changes the edge lacks. */
export interface SyncResponse {
  lamport: number;
  heads: string[];
  changes: string[];
  /** Fields with concurrent writes after the merge (the document shows one winner). */
  conflicts: string[];
}

const HEAD = /^[0-9a-f]{64}$/;
export const MAX_CHANGES = 1000;

export function parseSyncRequest(body: unknown): SyncRequest | string {
  if (!body || typeof body !== "object") return "body must be a JSON object";
  const b = body as Record<string, unknown>;
  if (!Number.isSafeInteger(b.lamport) || (b.lamport as number) < 0) return "lamport must be a non-negative integer";
  if (!Array.isArray(b.heads) || !b.heads.every((h) => typeof h === "string" && HEAD.test(h))) return "heads must be hex change hashes";
  if (!Array.isArray(b.changes) || !b.changes.every((c) => typeof c === "string")) return "changes must be base64 strings";
  if (b.changes.length > MAX_CHANGES) return `at most ${MAX_CHANGES} changes per sync`;
  return { lamport: b.lamport as number, heads: b.heads as string[], changes: b.changes as string[] };
}

export interface StoredState {
  asset_key: string;
  state: AssetStateDoc;
  lamport: number;
  heads: string[];
  updated_at: string;
  conflicts: Record<string, unknown[]>;
}

export interface SyncLogEntry {
  id: string;
  device_id: string | null;
  lamport: number;
  changes: Uint8Array[];
  received_at: string;
}

/** A console's edit as plain fields; each one given changes that field. */
export interface StateEdit {
  status?: string;
  /** null clears the driver. */
  driver?: string | null;
  odometer_km?: number;
  add_note?: string;
  add_cargo?: string;
  remove_cargo?: string;
}

const EDIT_KEYS = ["status", "driver", "odometer_km", "add_note", "add_cargo", "remove_cargo"] as const;

/** The edit's fields that change something, in a fixed order. */
export function editedFields(edit: StateEdit): string[] {
  return EDIT_KEYS.filter((k) => edit[k] !== undefined);
}

/** Applies an edit inside an Automerge change. */
export function applyEdit(d: AssetStateDoc, edit: StateEdit): void {
  if (edit.status !== undefined) d.status = edit.status;
  if (edit.driver !== undefined) d.driver = edit.driver;
  if (edit.odometer_km !== undefined) d.odometer_km = edit.odometer_km;
  if (edit.add_note !== undefined) d.notes.push(edit.add_note);
  if (edit.add_cargo !== undefined) d.cargo.push(edit.add_cargo);
  if (edit.remove_cargo !== undefined) {
    const i = d.cargo.indexOf(edit.remove_cargo);
    if (i >= 0) d.cargo.splice(i, 1);
  }
}

/** Thrown for a sync the server refuses (bad changes): the caller answers 422. */
export class SyncRejected extends Error {}

/** What a region publishes on `vehicle.state` when its document of an asset gains changes. */
export interface VehicleStateChange {
  asset_key: string;
  /** The region that merged them (and published them). */
  region: string;
  /** Automerge changes, base64. */
  changes: string[];
  heads: string[];
}

export interface EdgeSyncOptions {
  /**
   * With several regions: this region's name. Every merge that adds changes then
   * also writes them to the outbox for `vehicle.state`, in the same transaction,
   * for the other regions to merge (`applyRemote`).
   */
  region?: string;
}

/** Server side of edge sync: one Automerge document per asset in `asset_state`. */
export class PgEdgeSync {
  constructor(
    private readonly pool: Pool,
    private readonly options: EdgeSyncOptions = {},
  ) {}

  /**
   * Merges changes another region published. Automerge drops what this document
   * already has, so a copy that arrives twice, or changes both regions took from
   * the same vehicle, change nothing. Nothing is published again: each region
   * publishes only what it merged from its own clients, so copies never loop.
   * Returns how many changes were new here.
   */
  async applyRemote(event: VehicleStateChange): Promise<number> {
    let incoming: Uint8Array[];
    try {
      incoming = decodeChanges(event.changes);
    } catch (e) {
      throw new SyncRejected((e as Error).message);
    }
    return withTransaction(this.pool, async (client) => {
      const r = await this.merge(client, event.asset_key, `region:${event.region}`, incoming, 0, undefined, false);
      return r.added;
    });
  }

  /**
   * Merges an edge's changes. With `audit` (the dispatch console's syncs, not the
   * vehicles'), a sync that changes the document also goes into the audit log.
   */
  async sync(assetKey: string, deviceId: string | null, req: SyncRequest, audit?: { actor: string; details?: Record<string, unknown> }): Promise<SyncResponse> {
    let incoming: Uint8Array[];
    try {
      incoming = decodeChanges(req.changes);
    } catch (e) {
      throw new SyncRejected((e as Error).message);
    }
    return withTransaction(this.pool, async (client) => {
      const { doc, lamport } = await this.merge(client, assetKey, deviceId, incoming, req.lamport, audit);
      return { lamport, heads: A.getHeads(doc), changes: encodeChanges(changesSince(doc, req.heads)), conflicts: Object.keys(conflictsIn(doc)) };
    });
  }

  /**
   * An edit from an online dispatch console, as plain fields: the server makes it
   * an Automerge change by the console's own actor and merges it like any edge's
   * sync (so it meets vehicles' offline edits the same way), audited with `audit`.
   * A console that works offline syncs changes itself through `sync`.
   */
  async edit(assetKey: string, consoleId: string, edit: StateEdit, audit: { actor: string; details?: Record<string, unknown> }): Promise<StoredState> {
    const fields = editedFields(edit);
    if (fields.length === 0) throw new SyncRejected("nothing to change");
    const deviceId = `console:${consoleId}`;
    await withTransaction(this.pool, async (client) => {
      const current = await this.lockDoc(client, assetKey);
      const mine = A.clone(current.doc, { actor: actorFor(deviceId) });
      const next = A.change(mine, { message: `console edit: ${fields.join(", ")}` }, (d) => applyEdit(d, edit));
      const changes = A.getChanges(current.doc, next);
      await this.merge(client, assetKey, deviceId, changes, 0, { ...audit, details: { ...audit.details, fields } });
    });
    return (await this.state(assetKey))!;
  }

  /** The asset's document, created if new, locked for this transaction. */
  private async lockDoc(client: PoolClient, assetKey: string): Promise<{ doc: A.Doc<AssetStateDoc>; lamport: number }> {
    const fresh = newAssetDoc();
    await client.query("INSERT INTO asset_state (asset_key, doc, heads) VALUES ($1, $2, $3) ON CONFLICT (asset_key) DO NOTHING", [
      assetKey,
      Buffer.from(A.save(fresh)),
      A.getHeads(fresh),
    ]);
    const row = (
      await client.query<{ doc: Buffer; lamport: string }>("SELECT doc, lamport::text FROM asset_state WHERE asset_key = $1 FOR UPDATE", [assetKey])
    ).rows[0]!;
    return { doc: A.load<AssetStateDoc>(new Uint8Array(row.doc)), lamport: Number(row.lamport) };
  }

  /** Merges changes into the asset's document, logs them, and audits a change when asked. */
  private async merge(
    client: PoolClient,
    assetKey: string,
    deviceId: string | null,
    incoming: Uint8Array[],
    edgeLamport: number,
    audit?: { actor: string; details?: Record<string, unknown> },
    publish = true,
  ): Promise<{ doc: A.Doc<AssetStateDoc>; lamport: number; added: number }> {
    const current = await this.lockDoc(client, assetKey);
    let doc = current.doc;
    const before = A.getHeads(doc);
    try {
      doc = mergeChanges(doc, incoming);
    } catch (e) {
      throw new SyncRejected(`changes do not apply: ${(e as Error).message}`);
    }
    const clock = new LamportClock(current.lamport);
    const lamport = clock.observe(edgeLamport);
    const after = A.getHeads(doc);
    const added = changesSince(doc, before);
    const conflicts = conflictsIn(doc);
    await client.query("UPDATE asset_state SET doc = $2, heads = $3, lamport = $4, updated_at = NOW() WHERE asset_key = $1", [
      assetKey,
      Buffer.from(A.save(doc)),
      after,
      lamport,
    ]);
    if (added.length > 0) {
      const op = { changes: encodeChanges(added), heads_before: before, heads_after: after, conflicts };
      await client.query(
        `INSERT INTO edge_sync_log (asset_id, asset_key, edge_device_id, crdt_op, lamport_ts)
         VALUES ((SELECT id FROM assets WHERE source = split_part($1, ':', 1)
                    AND external_id = substr($1, length(split_part($1, ':', 1)) + 2)), $1, $2, $3, $4)`,
        [assetKey, deviceId ?? "unregistered", JSON.stringify(op), edgeLamport],
      );
      if (audit) {
        await appendAudit(client, {
          actor: audit.actor,
          action: "asset_state.edited",
          resourceType: "asset_state",
          resourceId: assetKey,
          details: { ...audit.details, edge: deviceId, changes: added.length, heads_after: after, conflicts: Object.keys(conflicts) },
        });
      }
      if (publish && this.options.region) {
        const event: VehicleStateChange = { asset_key: assetKey, region: this.options.region, changes: encodeChanges(added), heads: after };
        await enqueueOutbox(client, [stateChange(Topics.VehicleState, "asset_state.changed", assetKey, event)]);
      }
    }
    return { doc, lamport, added: added.length };
  }

  async state(assetKey: string): Promise<StoredState | null> {
    const r = await this.pool.query<{ doc: Buffer; lamport: string; heads: string[]; updated_at: Date }>(
      "SELECT doc, lamport::text, heads, updated_at FROM asset_state WHERE asset_key = $1",
      [assetKey],
    );
    const row = r.rows[0];
    if (!row) return null;
    const doc = A.load<AssetStateDoc>(new Uint8Array(row.doc));
    return {
      asset_key: assetKey,
      state: A.toJS(doc) as AssetStateDoc,
      lamport: Number(row.lamport),
      heads: row.heads,
      updated_at: row.updated_at.toISOString(),
      conflicts: conflictsIn(doc),
    };
  }

  /** Every sync for the asset, oldest first: the input to the replay tool. */
  async log(assetKey: string): Promise<SyncLogEntry[]> {
    const r = await this.pool.query<{ seq: string; device_id: string; lamport: string; changes: string[]; received_at: Date }>(
      `SELECT seq::text, edge_device_id AS device_id, lamport_ts::text AS lamport, crdt_op->'changes' AS changes, applied_at AS received_at
       FROM edge_sync_log WHERE asset_key = $1 ORDER BY seq`,
      [assetKey],
    );
    return r.rows.map((row) => ({
      id: row.seq,
      device_id: row.device_id,
      lamport: Number(row.lamport),
      changes: decodeChanges(row.changes),
      received_at: row.received_at.toISOString(),
    }));
  }
}

/** The document a set of synced changes builds, as stable JSON (for comparing replays). */
export function stateJson(changes: readonly Uint8Array[]): string {
  return stableJson(A.toJS(mergeChanges(newAssetDoc(), changes)));
}
