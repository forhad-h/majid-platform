import { DatabaseSync } from "node:sqlite";
import type { TelemetryEvent } from "@majid/contracts";

export interface BufferedFix {
  seq: number;
  event: TelemetryEvent;
}

/** 72 hours: what the roadmap asks an edge device to ride out offline. */
export const DEFAULT_RETENTION_MS = 72 * 3600_000;

/**
 * The edge agent's durable store-and-forward buffer: an SQLite file (WAL, synchronous
 * writes) holding every signed fix until the gateway has accepted it. Fixes keep the
 * order they were recorded in (`seq`), so the backlog uploads in order after an
 * outage; fixes older than the retention are dropped (and counted) rather than
 * filling the disk.
 */
export class FixBuffer {
  private readonly db: DatabaseSync;
  dropped = 0;

  constructor(
    path: string,
    private readonly retentionMs = DEFAULT_RETENTION_MS,
    private readonly now: () => number = Date.now,
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS fixes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_ms INTEGER NOT NULL,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
  }

  /** The next sequence number the agent should use for an event id. */
  nextSeq(): number {
    const row = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'fixes'").get() as { seq: number } | undefined;
    return (row?.seq ?? 0) + 1;
  }

  /** Stores fixes in one transaction; on return they survive a crash. */
  append(events: readonly TelemetryEvent[]): void {
    const insert = this.db.prepare("INSERT INTO fixes (ts_ms, body) VALUES (?, ?)");
    this.db.exec("BEGIN");
    try {
      for (const e of events) insert.run(Date.parse(e.ts), JSON.stringify(e));
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** The oldest fixes not yet accepted, in order. */
  oldest(limit: number): BufferedFix[] {
    const rows = this.db.prepare("SELECT seq, body FROM fixes ORDER BY seq LIMIT ?").all(limit) as { seq: number; body: string }[];
    return rows.map((r) => ({ seq: r.seq, event: JSON.parse(r.body) as TelemetryEvent }));
  }

  /** Forgets every fix up to and including `seq` (the gateway has them). */
  ack(seq: number): void {
    this.db.prepare("DELETE FROM fixes WHERE seq <= ?").run(seq);
  }

  /** Drops fixes older than the retention; returns how many. */
  prune(): number {
    const r = this.db.prepare("DELETE FROM fixes WHERE ts_ms < ?").run(this.now() - this.retentionMs);
    const n = Number(r.changes);
    this.dropped += n;
    return n;
  }

  pending(): number {
    return Number((this.db.prepare("SELECT count(*) AS n FROM fixes").get() as { n: number }).n);
  }

  close(): void {
    this.db.close();
  }
}
