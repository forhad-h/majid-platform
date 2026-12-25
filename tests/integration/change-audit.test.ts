/**
 * Geofence changes and alert acknowledgements through the query API land in the
 * tamper-evident audit log, in the same transaction as the change, with the
 * caller's name and address: verified for a signed-in caller (an OIDC access
 * token), unverified otherwise; the chain still verifies.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createPool, listAudit, migrate, verifyAuditLog, type Pool } from "@majid/db";
import { PgGeofenceStore } from "@majid/geofences";
import { createTestIssuer } from "bayt-al-hikma/auth/testing";
import { buildQueryApi } from "../../services/query-api/src/app.ts";
import { PgLatestPositionStore } from "../../services/query-api/src/store.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const polygon = { type: "Polygon", coordinates: [[[8, 47], [8.1, 47], [8.1, 47.1], [8, 47.1], [8, 47]]] };
let pool: Pool;
let api: FastifyInstance;
let store: PgGeofenceStore;
const as = { "x-majid-actor": "ops.lee" };

beforeAll(async () => {
  pool = createPool();
  await migrate(pool);
  store = new PgGeofenceStore(pool);
  api = buildQueryApi({ store: new PgLatestPositionStore(pool), geofences: store });
});

afterAll(async () => {
  await api?.close();
  await pool.query("DELETE FROM alerts WHERE asset_key = $1", [`audit-it:${run}`]);
  await pool.end();
});

describe("audit of geofence and alert changes", () => {
  it("records create, update and delete with who and what changed", async () => {
    const created = await api.inject({ method: "POST", url: "/v1/geofences", headers: as, payload: { name: `Depot ${run}`, polygon } });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    await api.inject({ method: "PATCH", url: `/v1/geofences/${id}`, headers: as, payload: { name: `Depot ${run} north`, rules: { exit: false } } });
    await api.inject({ method: "PATCH", url: `/v1/geofences/${id}`, payload: { polygon } });
    expect((await api.inject({ method: "DELETE", url: `/v1/geofences/${id}`, headers: as })).statusCode).toBe(204);

    const rows = await listAudit(pool, { resourceType: "geofence", resourceId: id });
    expect(rows.map((r) => [r.action, r.actor])).toEqual([
      ["geofence.created", "api:ops.lee"],
      ["geofence.updated", "api:ops.lee"],
      ["geofence.updated", "api:anonymous"],
      ["geofence.deleted", "api:ops.lee"],
    ]);
    expect(rows[1]!.details).toMatchObject({
      actor_verified: false,
      changes: { name: { from: `Depot ${run}`, to: `Depot ${run} north` }, rules: { from: { enter: true, exit: true }, to: { enter: true, exit: false } } },
    });
    expect(rows[2]!.details).toMatchObject({ polygon_changed: true, changes: {} });
    expect(rows[3]!.details).toMatchObject({ name: `Depot ${run} north` });
    expect(typeof rows[0]!.details?.ip).toBe("string");
  });

  it("records the first acknowledgement of an alert only", async () => {
    await store.insertAlerts([
      {
        alert_id: `sudden_stop:audit-it:${run}::1`,
        asset_key: `audit-it:${run}`,
        kind: "sudden_stop",
        severity: "critical",
        geofence_id: null,
        geofence_name: null,
        message: "stopped",
        event_ts: new Date().toISOString(),
        lat: 47,
        lon: 8,
      },
    ]);
    const alert = (await store.recentAlerts({ limit: 50 })).find((a) => a.asset_key === `audit-it:${run}`)!;
    expect((await api.inject({ method: "POST", url: `/v1/alerts/${alert.id}/ack`, headers: as })).statusCode).toBe(200);
    expect((await api.inject({ method: "POST", url: `/v1/alerts/${alert.id}/ack`, headers: as })).json().acknowledged_at).not.toBeNull();
    const rows = await listAudit(pool, { resourceType: "alert", resourceId: alert.id });
    expect(rows.map((r) => [r.action, r.actor])).toEqual([["alert.acknowledged", "api:ops.lee"]]);
    expect(rows[0]!.details).toMatchObject({ kind: "sudden_stop", asset_key: `audit-it:${run}` });
  });

  it("records a signed-in dispatcher by name, verified, and refuses unsigned changes when sign-in is required", async () => {
    const issuer = await createTestIssuer("http://oidc.test/realms/majid", "majid-api");
    const signed = buildQueryApi({
      store: new PgLatestPositionStore(pool),
      geofences: store,
      auth: { mode: "writes", verifier: issuer.verifier("majid-api") },
    });
    try {
      const token = await issuer.token({ username: "dana", givenName: "Dana", familyName: "Rossi", sub: "u-dana", roles: ["dispatcher"] });
      const created = await signed.inject({
        method: "POST",
        url: "/v1/geofences",
        headers: { authorization: `Bearer ${token}`, "x-majid-actor": "someone.else" },
        payload: { name: `Signed ${run}`, polygon },
      });
      expect(created.statusCode).toBe(201);
      const id = created.json().id as string;
      expect((await signed.inject({ method: "DELETE", url: `/v1/geofences/${id}`, headers: as })).statusCode).toBe(401);
      expect((await signed.inject({ method: "DELETE", url: `/v1/geofences/${id}`, headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(204);
      const rows = await listAudit(pool, { resourceType: "geofence", resourceId: id });
      expect(rows.map((r) => [r.action, r.actor])).toEqual([
        ["geofence.created", "user:dana"],
        ["geofence.deleted", "user:dana"],
      ]);
      expect(rows[0]!.details).toMatchObject({ actor_verified: true, sub: "u-dana", actor_name: "Dana Rossi", name: `Signed ${run}` });
    } finally {
      await signed.close();
    }
  });

  it("leaves the chain intact", async () => {
    expect(await verifyAuditLog(pool)).toMatchObject({ ok: true });
  });
});
