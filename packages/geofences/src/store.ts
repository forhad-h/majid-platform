import { cellToBigInt, type H3Cell } from "bayt-al-hikma/h3";
import { coveringFor, type IndexedGeofence } from "bayt-al-hikma/geofence";
import { changedFields } from "bayt-al-hikma/failover";
import type { GeoJsonPolygon } from "bayt-al-hikma/geo";
import { Topics } from "@majid/contracts";
import {
  appendAudit,
  claimRemoteChange,
  claimRemoteFields,
  enqueueOutbox,
  stateChange,
  withTransaction,
  type Pool,
  type Queryable,
  type RemoteApplyResult,
  type StateChange,
} from "@majid/db";
import { DEFAULT_RULES, type AlertEvent, type GeofenceRules } from "./alerts.ts";

export interface Geofence {
  id: string;
  name: string;
  description: string | null;
  polygon: GeoJsonPolygon;
  rules: GeofenceRules;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface GeofenceWithCovering extends Geofence {
  covering: { resolution: number; cells: H3Cell[] };
}

export interface NewGeofence {
  name: string;
  description?: string | null;
  polygon: GeoJsonPolygon;
  rules?: Partial<GeofenceRules>;
  active?: boolean;
}

export interface GeofencePatch {
  name?: string;
  description?: string | null;
  polygon?: GeoJsonPolygon;
  rules?: Partial<GeofenceRules>;
  active?: boolean;
}

export interface StoredAlert extends AlertEvent {
  id: string;
  triggered_at: string;
  acknowledged_at: string | null;
}

/** Geofences and alerts in Postgres. */
/**
 * Who made a change, for the audit log. The query API has no sign-in yet, so its
 * actor is the name the caller gives (`x-majid-actor`), marked unverified, with the
 * caller's address.
 */
export interface ChangeActor {
  actor: string;
  details?: Record<string, unknown>;
}

const SYSTEM: ChangeActor = { actor: "system" };

export interface GeofenceStore {
  list(opts?: { activeOnly?: boolean }): Promise<Geofence[]>;
  get(id: string): Promise<Geofence | null>;
  create(g: NewGeofence, by?: ChangeActor): Promise<Geofence>;
  update(id: string, patch: GeofencePatch, by?: ChangeActor): Promise<Geofence | null>;
  delete(id: string, by?: ChangeActor): Promise<boolean>;
  recentAlerts(opts: { since?: Date; geofenceId?: string; limit: number }): Promise<StoredAlert[]>;
  acknowledge(id: string, by?: ChangeActor): Promise<StoredAlert | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hexCell = (b: string): H3Cell => BigInt(b).toString(16);

const COLUMNS = `id, name, description, ST_AsGeoJSON(geom)::json AS polygon, rules, active,
  created_at, updated_at, covering_resolution, covering_cells::text[] AS covering_cells`;

interface Row {
  id: string;
  name: string;
  description: string | null;
  polygon: GeoJsonPolygon;
  rules: Partial<GeofenceRules>;
  active: boolean;
  created_at: Date;
  updated_at: Date;
  covering_resolution: number | null;
  covering_cells: string[];
}

function toGeofence(r: Row): Geofence {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    polygon: { type: "Polygon", coordinates: r.polygon.coordinates },
    rules: { ...DEFAULT_RULES, ...r.rules },
    active: r.active,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}

const ALERT_COLUMNS = `id, kind, severity, asset_key, geofence_id, message, event_ts, lat, lon, context,
  triggered_at, acknowledged_at`;

interface AlertRow {
  id: string;
  kind: AlertEvent["kind"];
  severity: AlertEvent["severity"];
  asset_key: string;
  geofence_id: string | null;
  message: string;
  event_ts: Date;
  lat: number;
  lon: number;
  context: Record<string, unknown> | null;
  triggered_at: Date;
  acknowledged_at: Date | null;
}

function toAlert(r: AlertRow): StoredAlert {
  const ctx = r.context ?? {};
  return {
    id: r.id,
    alert_id: String(ctx.alert_id ?? r.id),
    kind: r.kind,
    severity: r.severity,
    asset_key: r.asset_key,
    geofence_id: r.geofence_id,
    geofence_name: typeof ctx.geofence_name === "string" ? ctx.geofence_name : null,
    message: r.message,
    event_ts: r.event_ts.toISOString(),
    lat: r.lat,
    lon: r.lon,
    context: ctx,
    triggered_at: r.triggered_at.toISOString(),
    acknowledged_at: r.acknowledged_at?.toISOString() ?? null,
  };
}

/**
 * A geofence as the flat fields that change on their own and merge field by
 * field across regions: name, description, polygon, active and each alert rule
 * (`rules.enter`, `rules.exit`). Two regions changing different fields at once
 * both keep both changes (ADR 0016).
 */
export function geofenceFields(g: Pick<Geofence, "name" | "description" | "polygon" | "active" | "rules">): Record<string, unknown> {
  const out: Record<string, unknown> = { name: g.name, description: g.description, polygon: g.polygon, active: g.active };
  for (const [k, v] of Object.entries({ ...DEFAULT_RULES, ...g.rules })) out[`rules.${k}`] = v;
  return out;
}

/** The record with `fields` (some or all of geofenceFields) laid over it. */
export function withGeofenceFields<G extends Pick<Geofence, "name" | "description" | "polygon" | "active" | "rules">>(g: G, fields: Record<string, unknown>): G {
  const rules: Record<string, unknown> = { ...DEFAULT_RULES, ...g.rules };
  const out: Record<string, unknown> = { ...g };
  for (const [k, v] of Object.entries(fields)) {
    if (k.startsWith("rules.")) rules[k.slice("rules.".length)] = v;
    else if (k === "name" || k === "description" || k === "polygon" || k === "active") out[k] = v;
  }
  return { ...(out as G), rules: rules as unknown as GeofenceRules };
}

function geofenceChange(type: string, g: Geofence, changed: string[]) {
  const m = stateChange(Topics.StateChanges, type, `geofence:${g.id}`, g);
  return { ...m, payload: { ...(m.payload as StateChange<Geofence>), changed } };
}

export class PgGeofenceStore implements GeofenceStore {
  constructor(private readonly pool: Pool) {}

  async list(opts: { activeOnly?: boolean } = {}): Promise<Geofence[]> {
    const r = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM geofences ${opts.activeOnly ? "WHERE active" : ""} ORDER BY created_at, id`,
    );
    return r.rows.map(toGeofence);
  }

  /** Active geofences with their stored H3 covering, for the alert engine's index. */
  async indexed(): Promise<{ geofences: IndexedGeofence[]; names: Map<string, string>; rules: Map<string, GeofenceRules>; version: string }> {
    const r = await this.pool.query<Row>(`SELECT ${COLUMNS} FROM geofences WHERE active ORDER BY id`);
    const geofences: IndexedGeofence[] = [];
    const names = new Map<string, string>();
    const rules = new Map<string, GeofenceRules>();
    for (const row of r.rows) {
      const g = toGeofence(row);
      const covering =
        row.covering_resolution !== null && row.covering_cells.length > 0
          ? {
              resolution: row.covering_resolution,
              cells: row.covering_cells.map(hexCell),
            }
          : coveringFor(g.polygon);
      geofences.push({ id: g.id, polygon: g.polygon, covering });
      names.set(g.id, g.name);
      rules.set(g.id, g.rules);
    }
    return { geofences, names, rules, version: await this.version() };
  }

  /** Changes whenever a geofence is created, changed or deleted. */
  async version(): Promise<string> {
    const r = await this.pool.query<{ v: string }>(
      "SELECT count(*)::text || ':' || coalesce(max(updated_at)::text, '') AS v FROM geofences",
    );
    return r.rows[0]!.v;
  }

  async get(id: string, db: Queryable = this.pool, forUpdate = false): Promise<Geofence | null> {
    if (!UUID.test(id)) return null;
    const r = await db.query<Row>(`SELECT ${COLUMNS} FROM geofences WHERE id = $1${forUpdate ? " FOR UPDATE" : ""}`, [id]);
    return r.rows[0] ? toGeofence(r.rows[0]) : null;
  }

  /**
   * Each change also writes a `state.changes` event to the outbox and an entry to the
   * tamper-evident audit log, in the same transaction.
   */
  async create(g: NewGeofence, by: ChangeActor = SYSTEM): Promise<Geofence> {
    const covering = coveringFor(g.polygon);
    return withTransaction(this.pool, async (client) => {
      const r = await client.query<Row>(
        `INSERT INTO geofences (name, description, geom, rules, active, covering_resolution, covering_cells)
       VALUES ($1, $2, ST_SetSRID(ST_GeomFromGeoJSON($3), 4326), $4, $5, $6, $7::bigint[])
       RETURNING ${COLUMNS}`,
        [
          g.name,
          g.description ?? null,
          JSON.stringify(g.polygon),
          JSON.stringify({ ...DEFAULT_RULES, ...g.rules }),
          g.active ?? true,
          covering.resolution,
          covering.cells.map((c) => cellToBigInt(c).toString()),
        ],
      );
      const created = toGeofence(r.rows[0]!);
      await enqueueOutbox(client, [geofenceChange("geofence.created", created, Object.keys(geofenceFields(created)))]);
      await appendAudit(client, {
        actor: by.actor,
        action: "geofence.created",
        resourceType: "geofence",
        resourceId: created.id,
        details: { ...by.details, name: created.name, active: created.active, rules: created.rules, cells: covering.cells.length },
      });
      return created;
    });
  }

  async update(id: string, patch: GeofencePatch, by: ChangeActor = SYSTEM): Promise<Geofence | null> {
    if (!UUID.test(id)) return null;
    return withTransaction(this.pool, async (client) => {
      const current = await this.get(id, client, true);
      if (!current) return null;
      const polygon = patch.polygon ?? current.polygon;
      const covering = patch.polygon ? coveringFor(polygon) : null;
      const r = await client.query<Row>(
        `UPDATE geofences SET
         name = $2, description = $3, rules = $4, active = $5,
         geom = CASE WHEN $6::text IS NULL THEN geom ELSE ST_SetSRID(ST_GeomFromGeoJSON($6), 4326) END,
         covering_resolution = COALESCE($7, covering_resolution),
         covering_cells = COALESCE($8::bigint[], covering_cells),
         updated_at = NOW()
       WHERE id = $1 RETURNING ${COLUMNS}`,
        [
          id,
          patch.name ?? current.name,
          patch.description !== undefined ? patch.description : current.description,
          JSON.stringify({ ...current.rules, ...patch.rules }),
          patch.active ?? current.active,
          patch.polygon ? JSON.stringify(polygon) : null,
          covering?.resolution ?? null,
          covering ? covering.cells.map((c) => cellToBigInt(c).toString()) : null,
        ],
      );
      if (!r.rows[0]) return null;
      const updated = toGeofence(r.rows[0]);
      await enqueueOutbox(client, [geofenceChange("geofence.updated", updated, changedFields(geofenceFields(current), geofenceFields(updated)))]);
      // What changed, before and after; a new polygon is noted, not copied.
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const k of ["name", "description", "active"] as const)
        if (patch[k] !== undefined && patch[k] !== current[k]) changes[k] = { from: current[k], to: updated[k] };
      if (patch.rules && JSON.stringify(current.rules) !== JSON.stringify(updated.rules)) changes.rules = { from: current.rules, to: updated.rules };
      await appendAudit(client, {
        actor: by.actor,
        action: "geofence.updated",
        resourceType: "geofence",
        resourceId: id,
        details: { ...by.details, name: updated.name, changes, ...(patch.polygon ? { polygon_changed: true, cells: covering?.cells.length } : {}) },
      });
      return updated;
    });
  }

  async delete(id: string, by: ChangeActor = SYSTEM): Promise<boolean> {
    if (!UUID.test(id)) return false;
    return withTransaction(this.pool, async (client) => {
      // Alerts keep their history; the geofence link is cleared.
      await client.query("UPDATE alerts SET geofence_id = NULL WHERE geofence_id = $1", [id]);
      const r = await client.query<{ name: string }>("DELETE FROM geofences WHERE id = $1 RETURNING name", [id]);
      if ((r.rowCount ?? 0) === 0) return false;
      await appendAudit(client, {
        actor: by.actor,
        action: "geofence.deleted",
        resourceType: "geofence",
        resourceId: id,
        details: { ...by.details, name: r.rows[0]!.name },
      });
      await enqueueOutbox(client, [
        stateChange(Topics.StateChanges, "geofence.deleted", `geofence:${id}`, {
          id,
        }),
      ]);
      return true;
    });
  }

  /**
   * Applies a geofence change another region made (its `state.changes` event, copied
   * here). A delete applies when it is newer than what this region last made or
   * applied for the geofence. Any other change is merged field by field: it brings
   * only the fields it changed more recently than this region did, so a rename in
   * one region and a switch-off in another at the same time both survive (a change
   * without field versions, from before they existed, is taken whole when newer).
   * A change with nothing newer is dropped ("stale"). Nothing goes back into the
   * outbox, so copies never loop. The audit log records it with the region as the
   * actor, and updated_at is set to now, so the alert engine reloads its index.
   */
  async applyRemote(change: StateChange<Partial<Geofence>>, origin: string): Promise<RemoteApplyResult> {
    const id = change.entity_id.startsWith("geofence:") ? change.entity_id.slice("geofence:".length) : "";
    if (!UUID.test(id)) throw new Error(`not a geofence change: ${change.entity_id}`);
    const deleted = change.type === "geofence.deleted";
    return withTransaction(this.pool, async (client) => {
      const version = { at: change.at, origin };
      const by = { actor: `region:${origin}`, details: { replicated_from: origin, version: change.at } };
      if (deleted) {
        if (!(await claimRemoteChange(client, change.entity_id, version, true))) return "stale";
        await client.query("UPDATE alerts SET geofence_id = NULL WHERE geofence_id = $1", [id]);
        const r = await client.query<{ name: string }>("DELETE FROM geofences WHERE id = $1 RETURNING name", [id]);
        if (r.rows[0]) {
          await appendAudit(client, { ...by, action: "geofence.deleted", resourceType: "geofence", resourceId: id, details: { ...by.details, name: r.rows[0].name } });
        }
        return "applied";
      }
      const g = change.data;
      if (!g.polygon || typeof g.name !== "string") throw new Error(`geofence change ${change.entity_id} has no polygon or name`);
      const incoming = { name: g.name, description: g.description ?? null, polygon: g.polygon, active: g.active ?? true, rules: { ...DEFAULT_RULES, ...g.rules } };
      const take = change.field_versions
        ? await claimRemoteFields(client, change.entity_id, version, change.field_versions)
        : (await claimRemoteChange(client, change.entity_id, version, false))
          ? "all"
          : null;
      if (take === null || take.length === 0) return "stale";
      const current = take === "all" ? null : await this.get(id, client, true);
      let next = incoming;
      if (current && take !== "all") {
        const from = geofenceFields(incoming);
        next = withGeofenceFields(
          { name: current.name, description: current.description, polygon: current.polygon, active: current.active, rules: current.rules },
          Object.fromEntries(take.map((f) => [f, from[f]])),
        );
      }
      const covering = coveringFor(next.polygon);
      const r = await client.query<{ inserted: boolean }>(
        `INSERT INTO geofences (id, name, description, geom, rules, active, covering_resolution, covering_cells, created_at, updated_at)
         VALUES ($1, $2, $3, ST_SetSRID(ST_GeomFromGeoJSON($4), 4326), $5, $6, $7, $8::bigint[], COALESCE($9::timestamptz, NOW()), NOW())
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, geom = EXCLUDED.geom,
           rules = EXCLUDED.rules, active = EXCLUDED.active, covering_resolution = EXCLUDED.covering_resolution,
           covering_cells = EXCLUDED.covering_cells, updated_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [
          id,
          next.name,
          next.description,
          JSON.stringify(next.polygon),
          JSON.stringify(next.rules),
          next.active,
          covering.resolution,
          covering.cells.map((c) => cellToBigInt(c).toString()),
          g.created_at ?? null,
        ],
      );
      await appendAudit(client, {
        ...by,
        action: r.rows[0]!.inserted ? "geofence.created" : "geofence.updated",
        resourceType: "geofence",
        resourceId: id,
        details: { ...by.details, name: next.name, active: next.active, rules: next.rules, cells: covering.cells.length, fields: take },
      });
      return "applied";
    });
  }

  /** Writes alerts once each (a redelivered fix raises the same alert id again). */
  async insertAlerts(alerts: readonly AlertEvent[]): Promise<number> {
    if (alerts.length === 0) return 0;
    const r = await this.pool.query(
      `INSERT INTO alerts (asset_id, asset_key, geofence_id, kind, severity, message, event_ts, lat, lon, context)
       SELECT a.id, u.asset_key, g.id, u.kind, u.severity, u.message, u.event_ts, u.lat, u.lon, u.context::jsonb
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[],
                   $7::float8[], $8::float8[], $9::text[])
         AS u(asset_key, geofence_id, kind, severity, message, event_ts, lat, lon, context)
       LEFT JOIN assets a
         ON a.source = split_part(u.asset_key, ':', 1)
        AND a.external_id = substr(u.asset_key, length(split_part(u.asset_key, ':', 1)) + 2)
       LEFT JOIN geofences g ON g.id::text = u.geofence_id
       ON CONFLICT DO NOTHING`,
      [
        alerts.map((a) => a.asset_key),
        alerts.map((a) => a.geofence_id),
        alerts.map((a) => a.kind),
        alerts.map((a) => a.severity),
        alerts.map((a) => a.message),
        alerts.map((a) => a.event_ts),
        alerts.map((a) => a.lat),
        alerts.map((a) => a.lon),
        alerts.map((a) =>
          JSON.stringify({
            ...a.context,
            alert_id: a.alert_id,
            geofence_name: a.geofence_name,
          }),
        ),
      ],
    );
    return r.rowCount ?? 0;
  }

  async recentAlerts(opts: { since?: Date; geofenceId?: string; limit: number }): Promise<StoredAlert[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.since) {
      params.push(opts.since);
      where.push(`triggered_at >= $${params.length}`);
    }
    if (opts.geofenceId) {
      if (!UUID.test(opts.geofenceId)) return [];
      params.push(opts.geofenceId);
      where.push(`geofence_id = $${params.length}`);
    }
    params.push(opts.limit);
    const r = await this.pool.query<AlertRow>(
      `SELECT ${ALERT_COLUMNS} FROM alerts WHERE kind IS NOT NULL ${where.length ? `AND ${where.join(" AND ")}` : ""}
       ORDER BY triggered_at DESC, id LIMIT $${params.length}`,
      params,
    );
    return r.rows.map(toAlert);
  }

  /** Acknowledges an alert; the first acknowledgement goes into the audit log. */
  async acknowledge(id: string, by: ChangeActor = SYSTEM): Promise<StoredAlert | null> {
    if (!UUID.test(id)) return null;
    return withTransaction(this.pool, async (client) => {
      const first = await client.query<AlertRow>(
        `UPDATE alerts SET acknowledged_at = NOW() WHERE id = $1 AND acknowledged_at IS NULL RETURNING ${ALERT_COLUMNS}`,
        [id],
      );
      if (first.rows[0]) {
        const a = toAlert(first.rows[0]);
        await appendAudit(client, {
          actor: by.actor,
          action: "alert.acknowledged",
          resourceType: "alert",
          resourceId: id,
          details: { ...by.details, kind: a.kind, asset_key: a.asset_key, geofence_id: a.geofence_id },
        });
        return a;
      }
      const r = await client.query<AlertRow>(`SELECT ${ALERT_COLUMNS} FROM alerts WHERE id = $1`, [id]);
      return r.rows[0] ? toAlert(r.rows[0]) : null;
    });
  }
}
