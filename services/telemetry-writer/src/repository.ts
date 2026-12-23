import { assetKey, type TelemetryEvent } from "@majid/contracts";
import { latLngToCellBigInt } from "bayt-al-hikma/h3";
import type { Pool, PoolClient } from "@majid/db";

interface CachedAsset {
  id: string;
  callsign: string | null;
}

/**
 * Remembers asset ids so a steady stream of fixes doesn't upsert `assets` on every
 * batch. An asset is upserted again when it is new to this process or its
 * callsign changes (aircraft change callsign between flights).
 */
export class AssetCache {
  private readonly map = new Map<string, CachedAsset>();
  constructor(private readonly maxEntries = 200_000) {}

  get(key: string): CachedAsset | undefined {
    return this.map.get(key);
  }

  set(key: string, value: CachedAsset): void {
    if (this.map.size >= this.maxEntries && !this.map.has(key)) {
      // Simple bound: drop the oldest entry. Good enough until Phase 2's Redis cache.
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, value);
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }
}

export interface WriteResult {
  received: number;
  inserted: number;
  duplicates: number;
  assetsUpserted: number;
}

/** Assets in a batch that need an upsert: unknown here, or callsign changed. */
export function assetsToUpsert(events: TelemetryEvent[], cache: AssetCache): TelemetryEvent[] {
  const latest = new Map<string, TelemetryEvent>();
  for (const e of events) {
    const key = assetKey(e);
    const prev = latest.get(key);
    if (!prev || Date.parse(prev.ts) <= Date.parse(e.ts)) latest.set(key, e);
  }
  return [...latest.entries()]
    .filter(([key, e]) => {
      const cached = cache.get(key);
      if (!cached) return true;
      return e.callsign != null && e.callsign !== cached.callsign;
    })
    .map(([, e]) => e);
}

const UPSERT_ASSETS_SQL = `
INSERT INTO assets (source, external_id, asset_type, callsign, metadata)
SELECT u.source, u.external_id, u.asset_type, u.callsign, u.metadata::jsonb
FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
  AS u(source, external_id, asset_type, callsign, metadata)
ON CONFLICT (source, external_id) DO UPDATE
  SET callsign = COALESCE(EXCLUDED.callsign, assets.callsign),
      metadata = assets.metadata || EXCLUDED.metadata
RETURNING id, source, external_id, callsign`;

const LOOKUP_ASSETS_SQL = `
SELECT a.id, a.source, a.external_id, a.callsign
FROM assets a
JOIN unnest($1::text[], $2::text[]) AS u(source, external_id)
  ON a.source = u.source AND a.external_id = u.external_id`;

const INSERT_TELEMETRY_SQL = `
INSERT INTO telemetry
  (asset_id, ts, geom, speed_mps, heading_deg, altitude_m, accuracy_m, battery_pct, source, h3_cell, signature)
SELECT u.asset_id, u.ts, ST_SetSRID(ST_MakePoint(u.lon, u.lat), 4326),
       u.speed, u.heading, u.altitude, u.accuracy, u.battery, u.source, u.h3, u.signature
FROM unnest($1::uuid[], $2::timestamptz[], $3::float8[], $4::float8[], $5::float8[], $6::float8[],
            $7::float8[], $8::float8[], $9::float8[], $10::text[], $11::int8[], $12::text[])
  AS u(asset_id, ts, lat, lon, speed, heading, altitude, accuracy, battery, source, h3, signature)
ON CONFLICT (asset_id, ts) DO NOTHING`;

export class TelemetryRepository {
  constructor(
    private readonly pool: Pool,
    private readonly h3Resolution: number,
    private readonly cache = new AssetCache(),
  ) {}

  /** Write one batch in one transaction. Re-delivered fixes are skipped, not duplicated. */
  async write(events: TelemetryEvent[]): Promise<WriteResult> {
    if (events.length === 0) return { received: 0, inserted: 0, duplicates: 0, assetsUpserted: 0 };
    const client = await this.pool.connect();
    const cachedHere: string[] = [];
    try {
      await client.query("BEGIN");
      const assetsUpserted = await this.resolveAssets(client, events, cachedHere);
      const inserted = await this.insertTelemetry(client, events);
      await client.query("COMMIT");
      return { received: events.length, inserted, duplicates: events.length - inserted, assetsUpserted };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      // Asset ids learned in a rolled-back transaction may not exist: forget them.
      for (const key of cachedHere) this.cache.delete(key);
      throw e;
    } finally {
      client.release();
    }
  }

  private async resolveAssets(client: PoolClient, events: TelemetryEvent[], cachedHere: string[]): Promise<number> {
    const pending = assetsToUpsert(events, this.cache);
    if (pending.length > 0) {
      const r = await client.query<{ id: string; source: string; external_id: string; callsign: string | null }>(
        UPSERT_ASSETS_SQL,
        [
          pending.map((e) => e.source),
          pending.map((e) => e.external_id),
          pending.map((e) => e.asset_type),
          pending.map((e) => e.callsign ?? null),
          pending.map((e) => JSON.stringify(e.asset_metadata ?? {})),
        ],
      );
      for (const row of r.rows) {
        this.cache.set(assetKey(row), { id: row.id, callsign: row.callsign });
        cachedHere.push(assetKey(row));
      }
    }
    // An entry can fall out of the bounded cache mid-batch; look those up.
    const missing = [...new Set(events.map(assetKey))].filter((k) => !this.cache.get(k));
    if (missing.length > 0) {
      const pairs = missing.map((k) => events.find((e) => assetKey(e) === k)!);
      const r = await client.query<{ id: string; source: string; external_id: string; callsign: string | null }>(
        LOOKUP_ASSETS_SQL,
        [pairs.map((e) => e.source), pairs.map((e) => e.external_id)],
      );
      for (const row of r.rows) this.cache.set(assetKey(row), { id: row.id, callsign: row.callsign });
    }
    return pending.length;
  }

  private async insertTelemetry(client: PoolClient, events: TelemetryEvent[]): Promise<number> {
    const ids: string[] = [];
    for (const e of events) {
      const cached = this.cache.get(assetKey(e));
      if (!cached) throw new Error(`asset ${assetKey(e)} was not resolved`);
      ids.push(cached.id);
    }
    const r = await client.query(INSERT_TELEMETRY_SQL, [
      ids,
      events.map((e) => e.ts),
      events.map((e) => e.lat),
      events.map((e) => e.lon),
      events.map((e) => e.speed_mps ?? null),
      events.map((e) => e.heading_deg ?? null),
      events.map((e) => e.altitude_m ?? null),
      events.map((e) => e.accuracy_m ?? null),
      events.map((e) => e.battery_pct ?? null),
      events.map((e) => e.source),
      events.map((e) => latLngToCellBigInt(e.lat, e.lon, this.h3Resolution).toString()),
      events.map((e) => e.signature ?? null),
    ]);
    return r.rowCount ?? 0;
  }
}
