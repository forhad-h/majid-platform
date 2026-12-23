import { DatabaseSync } from "node:sqlite";
import * as A from "@automerge/automerge";
import { actorFor, newAssetDoc, type AssetStateDoc, type SyncRequest, type SyncResponse } from "@majid/edge-sync";
import { LamportClock, changesSince, decodeChanges, encodeChanges, mergeChanges } from "bayt-al-hikma/crdt";
import type { SyncSender } from "./transport.ts";

/**
 * The asset's state as this edge knows it: an Automerge document the edge changes
 * offline and merges with the server when it can reach it. Kept in SQLite with the
 * server heads it last synced to and its Lamport clock, so a restart loses nothing.
 */
export class EdgeAssetState {
  private readonly db: DatabaseSync;
  private doc: A.Doc<AssetStateDoc>;
  private syncedHeads: string[];
  private readonly clock: LamportClock;

  constructor(path: string, deviceId: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS asset_state (id INTEGER PRIMARY KEY CHECK (id = 1), doc BLOB NOT NULL, synced_heads TEXT NOT NULL, lamport INTEGER NOT NULL);
    `);
    const row = this.db.prepare("SELECT doc, synced_heads, lamport FROM asset_state WHERE id = 1").get() as
      | { doc: Uint8Array; synced_heads: string; lamport: number }
      | undefined;
    const actor = actorFor(deviceId);
    this.doc = row ? A.load<AssetStateDoc>(new Uint8Array(row.doc), { actor }) : newAssetDoc(actor);
    this.syncedHeads = row ? (JSON.parse(row.synced_heads) as string[]) : [];
    this.clock = new LamportClock(row?.lamport ?? 0);
    if (!row) this.save();
  }

  get state(): AssetStateDoc {
    return A.toJS(this.doc) as AssetStateDoc;
  }

  get lamport(): number {
    return this.clock.value;
  }

  /** A local change (works offline). Returns the change's Lamport time. */
  update(fn: (d: AssetStateDoc) => void): number {
    const t = this.clock.tick();
    this.doc = A.change(this.doc, { message: `lamport ${t}` }, fn);
    this.save();
    return t;
  }

  /** What to send: everything since the server heads we last saw. */
  syncRequest(): SyncRequest {
    return { lamport: this.clock.value, heads: A.getHeads(this.doc), changes: encodeChanges(changesSince(this.doc, this.syncedHeads)) };
  }

  /** Merges the server's answer and remembers its heads. */
  applySyncResponse(res: SyncResponse): void {
    this.doc = mergeChanges(this.doc, decodeChanges(res.changes));
    this.clock.observe(res.lamport);
    this.syncedHeads = res.heads;
    this.save();
  }

  /** One round trip. False when the server can't be reached (try again later). */
  async sync(send: SyncSender): Promise<boolean> {
    let res: SyncResponse;
    try {
      res = await send(this.syncRequest());
    } catch {
      return false;
    }
    this.applySyncResponse(res);
    return true;
  }

  private save(): void {
    this.db
      .prepare(
        `INSERT INTO asset_state (id, doc, synced_heads, lamport) VALUES (1, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET doc = excluded.doc, synced_heads = excluded.synced_heads, lamport = excluded.lamport`,
      )
      .run(A.save(this.doc), JSON.stringify(this.syncedHeads), this.clock.value);
  }

  close(): void {
    this.db.close();
  }
}
