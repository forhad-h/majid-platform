import type { Pool } from "@majid/db";
import type { SavedAssetState } from "./rules.ts";

/** Where the alert engine keeps per-asset state between restarts. */
export interface AssetStateStore {
  /** Every saved state newer than `sinceMs`. */
  load(sinceMs: number): Promise<SavedAssetState[]>;
  save(states: readonly SavedAssetState[]): Promise<void>;
  /** Forgets assets not seen since `beforeMs`; returns how many. */
  prune(beforeMs: number): Promise<number>;
}

/** The `alert_engine_state` table (migration 0009). */
export class PgAssetStateStore implements AssetStateStore {
  constructor(private readonly pool: Pool) {}

  async load(sinceMs: number): Promise<SavedAssetState[]> {
    const r = await this.pool.query<{ asset_key: string; ts_ms: string; inside: string[]; speeds: SavedAssetState["speeds"]; stopped: boolean }>(
      `SELECT asset_key, (extract(epoch FROM last_ts) * 1000)::bigint AS ts_ms, inside, speeds, stopped
         FROM alert_engine_state WHERE last_ts >= to_timestamp($1 / 1000.0)`,
      [sinceMs],
    );
    return r.rows.map((row) => ({ asset_key: row.asset_key, ts_ms: Number(row.ts_ms), inside: row.inside, speeds: row.speeds, stopped: row.stopped }));
  }

  async save(states: readonly SavedAssetState[]): Promise<void> {
    if (states.length === 0) return;
    // One statement per batch; a row only moves forward in time.
    await this.pool.query(
      `INSERT INTO alert_engine_state (asset_key, last_ts, inside, speeds, stopped, updated_at)
       SELECT s.asset_key, to_timestamp(s.ts_ms / 1000.0), s.inside, s.speeds, s.stopped, now()
         FROM jsonb_to_recordset($1::jsonb) AS s(asset_key text, ts_ms double precision, inside text[], speeds jsonb, stopped boolean)
       ON CONFLICT (asset_key) DO UPDATE
         SET last_ts = EXCLUDED.last_ts, inside = EXCLUDED.inside, speeds = EXCLUDED.speeds, stopped = EXCLUDED.stopped, updated_at = now()
         WHERE alert_engine_state.last_ts <= EXCLUDED.last_ts`,
      [JSON.stringify(states)],
    );
  }

  async prune(beforeMs: number): Promise<number> {
    const r = await this.pool.query("DELETE FROM alert_engine_state WHERE last_ts < to_timestamp($1 / 1000.0)", [beforeMs]);
    return r.rowCount ?? 0;
  }
}
