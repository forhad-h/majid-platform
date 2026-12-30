/**
 * Geofence and device changes copied between regions (ADR 0016, 2026-12-30), with
 * two databases standing in for regions a and b: each change carries a version,
 * the other region applies it only when it is newer (last writer wins), a delete
 * keeps a tombstone, and nothing applied is published again. The Kafka path
 * (outbox, MirrorMaker 2, state mirror) runs in the three-region demo.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GeoJsonPolygon } from "bayt-al-hikma/geo";
import { createPool, listAudit, migrate, type Pool, type StateChange } from "@majid/db";
import { PgDeviceRegistry, type Device } from "@majid/devices";
import { PgGeofenceStore, type Geofence } from "@majid/geofences";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const DB_B = `majid_it_repl_${run}`.replace(/[^a-z0-9_]/g, "");
const square = (lon: number, lat: number, d: number): GeoJsonPolygon => ({
  type: "Polygon",
  coordinates: [
    [
      [lon, lat],
      [lon + d, lat],
      [lon + d, lat + d],
      [lon, lat + d],
      [lon, lat],
    ],
  ],
});

let admin: Pool;
let a: Pool;
let b: Pool;
const fencesIn = (p: Pool) => new PgGeofenceStore(p);
const fenceIds: string[] = [];
const devicesIn = (p: Pool) => new PgDeviceRegistry(p, 0);

/** Runs a change as region `region` would (its name goes into the version). */
async function as<T>(region: string, fn: () => Promise<T>): Promise<T> {
  const before = process.env.MAJID_REGION;
  process.env.MAJID_REGION = region;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.MAJID_REGION;
    else process.env.MAJID_REGION = before;
  }
}

/** The newest change a region published for a record: what MirrorMaker 2 would copy. */
async function published<T>(p: Pool, entity: string): Promise<StateChange<T>> {
  const r = await p.query<{ payload: string }>("SELECT payload FROM outbox WHERE topic = 'state.changes' AND msg_key = $1 ORDER BY id DESC LIMIT 1", [entity]);
  return JSON.parse(r.rows[0]!.payload) as StateChange<T>;
}
const outboxCount = async (p: Pool, entity: string) =>
  Number((await p.query<{ n: string }>("SELECT count(*) AS n FROM outbox WHERE msg_key = $1", [entity])).rows[0]!.n);

beforeAll(async () => {
  a = createPool();
  await migrate(a);
  admin = createPool(undefined, 1);
  await admin.query(`CREATE DATABASE ${DB_B}`);
  const url = new URL(process.env.DATABASE_URL ?? "postgres://majid:majid@localhost:5432/majid");
  url.pathname = `/${DB_B}`;
  b = createPool(url.toString(), 3);
  await migrate(b);
}, 120_000);

afterAll(async () => {
  const entities = [...fenceIds.map((id) => `geofence:${id}`)];
  await a?.query("DELETE FROM outbox WHERE msg_key = ANY($1) OR msg_key LIKE $2", [entities, `device:${run}-%`]);
  await a?.query("DELETE FROM entity_versions WHERE entity_id = ANY($1) OR entity_id LIKE $2", [entities, `device:${run}-%`]);
  await a?.query("DELETE FROM devices WHERE device_id LIKE $1", [`${run}-%`]);
  await a?.query("DELETE FROM geofences WHERE name LIKE $1", [`%${run}%`]);
  await b?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_B} WITH (FORCE)`);
  await admin?.end();
  await a?.end();
});

describe("geofences across regions", () => {
  it("copies a change once, takes the newer one, and keeps a delete", async () => {
    const created = await as("a", () => fencesIn(a).create({ name: `Depot ${run}`, polygon: square(8.5, 47.3, 0.02) }));
    fenceIds.push(created.id);
    const entity = `geofence:${created.id}`;
    const fromA = await published<Geofence>(a, entity);
    expect(fromA).toMatchObject({ type: "geofence.created", region: "a" });

    // Region b applies it, under the same id; a second copy changes nothing.
    expect(await fencesIn(b).applyRemote(fromA, "a")).toBe("applied");
    expect(await fencesIn(b).applyRemote(fromA, "a")).toBe("stale");
    expect((await fencesIn(b).get(created.id))!.name).toBe(`Depot ${run}`);
    expect(await outboxCount(b, entity)).toBe(0);

    // Region b renames it; a takes the rename, and a stale copy of a's own create changes nothing.
    await as("b", () => fencesIn(b).update(created.id, { name: `Depot ${run} (north gate)` }));
    const fromB = await published<Geofence>(b, entity);
    expect(fromB.region).toBe("b");
    expect(Date.parse(fromB.at)).toBeGreaterThan(Date.parse(fromA.at));
    expect(await fencesIn(a).applyRemote(fromB, "b")).toBe("applied");
    expect((await fencesIn(a).get(created.id))!.name).toBe(`Depot ${run} (north gate)`);
    expect(await outboxCount(a, entity)).toBe(1);

    const audit = await listAudit(a, { resourceType: "geofence", resourceId: created.id });
    expect(audit.at(-1)).toMatchObject({ actor: "region:b", action: "geofence.updated", details: { replicated_from: "b" } });

    // Region a deletes it; b deletes it, and b's older rename arriving late can't bring it back.
    await as("a", () => fencesIn(a).delete(created.id));
    const deleted = await published<{ id: string }>(a, entity);
    expect(await fencesIn(b).applyRemote(deleted, "a")).toBe("applied");
    expect(await fencesIn(b).get(created.id)).toBeNull();
    expect(await fencesIn(b).applyRemote(fromB, "b")).toBe("stale");
    expect(await fencesIn(b).get(created.id)).toBeNull();
  });

  it("gives a local change a newer version than one from a region whose clock runs ahead", async () => {
    const g = await as("a", () => fencesIn(a).create({ name: `Yard ${run}`, polygon: square(8.6, 47.4, 0.02) }));
    fenceIds.push(g.id);
    const entity = `geofence:${g.id}`;
    const ahead = new Date(Date.now() + 3_600_000).toISOString();
    const fromFuture = { ...(await published<Geofence>(a, entity)), type: "geofence.updated", at: ahead, data: { ...g, name: `Yard ${run} (ahead)` } };
    expect(await fencesIn(a).applyRemote(fromFuture, "c")).toBe("applied");
    await as("a", () => fencesIn(a).update(g.id, { name: `Yard ${run} (local)` }));
    const local = await published<Geofence>(a, entity);
    expect(Date.parse(local.at)).toBe(Date.parse(ahead) + 1);
    await as("a", () => fencesIn(a).delete(g.id));
  });
});

describe("devices across regions", () => {
  it("registers a device everywhere and carries its revocation back", async () => {
    const id = `${run}-van`;
    await as("a", () => devicesIn(a).upsert({ device_id: id, source: `repl-${run}`, external_id: "van-1", asset_type: "vehicle", cert_fingerprint: null, rate_limit_rps: null }));
    const registered = await published<Device>(a, `device:${id}`);
    expect(await devicesIn(b).applyRemote(registered, "a")).toBe("applied");
    expect(await devicesIn(b).get(id)).toMatchObject({ device_id: id, status: "active", external_id: "van-1" });

    await as("b", () => devicesIn(b).setStatus(id, "revoked"));
    const revoked = await published<Device>(b, `device:${id}`);
    expect(revoked.type).toBe("device.status_changed");
    expect(await devicesIn(a).applyRemote(revoked, "b")).toBe("applied");
    expect((await devicesIn(a).get(id))!.status).toBe("revoked");
    // The revocation is newer than the registration: a late copy of it changes nothing.
    expect(await devicesIn(a).applyRemote(registered, "a")).toBe("stale");
    expect((await devicesIn(a).notActiveSince(new Date(Date.now() - 60_000))).map((d) => d.device_id)).toContain(id);
    const audit = await listAudit(a, { resourceType: "device", resourceId: id });
    expect(audit.at(-1)).toMatchObject({ actor: "region:b", action: "device.revoked" });
  });

  it("skips a device whose vehicle id belongs to another device in this region", async () => {
    await as("b", () => devicesIn(b).upsert({ device_id: `${run}-old`, source: `repl-${run}`, external_id: "van-2", asset_type: "vehicle", cert_fingerprint: null, rate_limit_rps: null }));
    await as("a", () => devicesIn(a).upsert({ device_id: `${run}-new`, source: `repl-${run}`, external_id: "van-2", asset_type: "vehicle", cert_fingerprint: null, rate_limit_rps: null }));
    const fromA = await published<Device>(a, `device:${run}-new`);
    await expect(devicesIn(b).applyRemote(fromA, "a")).rejects.toThrow(/belongs to another device/);
    // Rolled back: the copy can be applied once the clash is fixed.
    await as("b", () => devicesIn(b).setStatus(`${run}-old`, "revoked"));
    await b.query("DELETE FROM devices WHERE device_id = $1", [`${run}-old`]);
    expect(await devicesIn(b).applyRemote(fromA, "a")).toBe("applied");
  });
});
