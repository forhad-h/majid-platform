/**
 * Device registry audit: every registration, change, revocation and re-activation
 * lands in the append-only, hash-chained audit log in the same transaction as the
 * change, and tampering with a row is caught.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, listAudit, migrate, verifyAuditLog, type Pool } from "@majid/db";
import { PgDeviceRegistry } from "../../services/ingest-gateway/src/devices.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const DEVICE = `it-audit-${run}`;
let pool: Pool;

beforeAll(async () => {
  pool = createPool();
  await migrate(pool);
});

afterAll(async () => {
  // Audit rows stay: the log is append-only by design.
  await pool.query("DELETE FROM outbox WHERE msg_key = $1", [`device:${DEVICE}`]);
  await pool.query("DELETE FROM devices WHERE device_id = $1", [DEVICE]);
  await pool.end();
});

describe("device audit log", () => {
  it("records who registered, changed, revoked and re-activated a device", async () => {
    const registry = new PgDeviceRegistry(pool, 0, Date.now, "cli:it-admin");
    const base = {
      device_id: DEVICE,
      source: "fleet-http",
      external_id: DEVICE,
      asset_type: "vehicle",
      cert_fingerprint: null,
      rate_limit_rps: null,
    };
    await registry.upsert(base);
    await registry.upsert({ ...base, rate_limit_rps: 5, public_key: "MCowBQYDK2VwAyEA" });
    expect(await registry.setStatus(DEVICE, "revoked")).toBe(true);
    expect(await registry.setStatus(DEVICE, "active")).toBe(true);
    expect(await registry.setStatus(`${DEVICE}-missing`, "revoked")).toBe(false);

    const rows = await listAudit(pool, { resourceType: "device", resourceId: DEVICE });
    expect(rows.map((r) => r.action)).toEqual(["device.registered", "device.updated", "device.revoked", "device.reactivated"]);
    expect(rows.every((r) => r.actor === "cli:it-admin")).toBe(true);
    expect(rows[1]!.details).toMatchObject({ rate_limit_rps: 5, status: "active" });
    expect(rows[1]!.details!.public_key_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[2]!.details).toEqual({ status: "revoked", previous_status: "active" });

    // Past ten rows, so an ordering by text ("10" before "2") would break the chain.
    for (let i = 0; i < 4; i++) {
      await registry.setStatus(DEVICE, "revoked");
      await registry.setStatus(DEVICE, "active");
    }
    expect(await listAudit(pool, { resourceId: DEVICE })).toHaveLength(12);
    const check = await verifyAuditLog(pool);
    expect(check).toMatchObject({ ok: true });
  });

  it("refuses to change or delete audit rows", async () => {
    await expect(pool.query("UPDATE audit_log SET actor = 'someone else' WHERE resource_id = $1", [DEVICE])).rejects.toMatchObject({
      code: "42501",
    });
    await expect(pool.query("DELETE FROM audit_log WHERE resource_id = $1", [DEVICE])).rejects.toMatchObject({ code: "42501" });
  });

  it("catches a row changed behind the trigger's back", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // A superuser can switch the trigger off; the chain still shows the change.
      await client.query("ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update_delete");
      await client.query(
        `UPDATE audit_log SET details = jsonb_set(details, '{status}', '"active"')
         WHERE seq = (SELECT max(seq) FROM audit_log WHERE resource_id = $1 AND action = 'device.revoked')`,
        [DEVICE],
      );
      const check = await verifyAuditLog(client);
      expect(check).toMatchObject({ ok: false, reason: "hash_mismatch" });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect((await verifyAuditLog(pool)).ok).toBe(true);
  });
});
