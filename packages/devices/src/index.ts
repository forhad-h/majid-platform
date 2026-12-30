/**
 * The device registry (plan 10): which devices may send telemetry, their
 * certificate pin, rate limit and signing key. Shared by the HTTP gateway and the
 * MQTT bridge's broker sign-in. Every change goes into the outbox and the audit log.
 */
import { Topics } from "@majid/contracts";
import { createHash } from "node:crypto";
import {
  appendAudit,
  claimRemoteChange,
  enqueueOutbox,
  ReplicationConflict,
  stateChange,
  withTransaction,
  type Pool,
  type RemoteApplyResult,
  type StateChange,
} from "@majid/db";

export interface Device {
  device_id: string;
  source: string;
  external_id: string;
  asset_type: string;
  status: "active" | "revoked";
  cert_fingerprint: string | null;
  rate_limit_rps: number | null;
  /** Ed25519 public key (raw, base64): when set, every fix must carry its signature. */
  public_key?: string | null;
}

export interface DeviceRegistry {
  get(deviceId: string): Promise<Device | null>;
}

/** Normalizes a SHA-256 certificate fingerprint: hex, upper case, no colons or spaces. */
export function normalizeFingerprint(fp: string): string {
  return fp.replace(/[\s:]/g, "").toUpperCase();
}

/** The SHA-256 fingerprint of a certificate given as base64 DER (or PEM), as `AB:CD:...`. */
export function certFingerprint(cert: string): string {
  const der = Buffer.from(cert.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, ""), "base64");
  const hex = createHash("sha256").update(der).digest("hex").toUpperCase();
  return hex.match(/.{2}/g)!.join(":");
}

/** What the audit log keeps of a device: its identity and policy, and a digest of its key. */
function auditDetails(d: Device): Record<string, unknown> {
  return {
    source: d.source,
    external_id: d.external_id,
    asset_type: d.asset_type,
    status: d.status,
    cert_fingerprint: d.cert_fingerprint,
    rate_limit_rps: d.rate_limit_rps,
    public_key_sha256: d.public_key ? createHash("sha256").update(d.public_key).digest("hex") : null,
  };
}

/** The `devices` table, with a short cache so a busy device costs no query per request. */
export class PgDeviceRegistry implements DeviceRegistry {
  private readonly cache = new Map<string, { device: Device | null; until: number }>();

  constructor(
    private readonly pool: Pool,
    private readonly cacheMs = 30_000,
    private readonly now: () => number = Date.now,
    /** Who makes changes through this registry, for the audit log (the CLI passes `cli:<user>`). */
    private readonly actor = "system",
  ) {}

  async get(deviceId: string): Promise<Device | null> {
    return this.cached(`id\u0000${deviceId}`, "device_id = $1", [deviceId]);
  }

  /** The device that sends as `externalId` for this source (the MQTT bridge knows only the topic's vehicle id). */
  async forAsset(source: string, externalId: string): Promise<Device | null> {
    return this.cached(`asset\u0000${source}\u0000${externalId}`, "source = $1 AND external_id = $2", [source, externalId]);
  }

  private async cached(key: string, where: string, params: string[]): Promise<Device | null> {
    const hit = this.cache.get(key);
    if (hit && hit.until > this.now()) return hit.device;
    const r = await this.pool.query<Device>(
      `SELECT device_id, source, external_id, asset_type, status, cert_fingerprint, rate_limit_rps, public_key
       FROM devices WHERE ${where}`,
      params,
    );
    const device = r.rows[0] ?? null;
    if (this.cache.size > 100_000) this.cache.clear();
    this.cache.set(key, { device, until: this.now() + this.cacheMs });
    return device;
  }

  /**
   * Registry changes also write a `state.changes` event to the outbox and a row to
   * the tamper-evident audit log, all in the same transaction.
   */
  async upsert(d: Omit<Device, "status"> & { status?: Device["status"] }): Promise<Device> {
    const device = await withTransaction(this.pool, async (client) => {
      const before = await client.query<Device>("SELECT status FROM devices WHERE device_id = $1 FOR UPDATE", [d.device_id]);
      const r = await client.query<Device>(
        `INSERT INTO devices (device_id, source, external_id, asset_type, status, cert_fingerprint, rate_limit_rps, public_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (device_id) DO UPDATE SET source = EXCLUDED.source, external_id = EXCLUDED.external_id,
         asset_type = EXCLUDED.asset_type, status = EXCLUDED.status, cert_fingerprint = EXCLUDED.cert_fingerprint,
         rate_limit_rps = EXCLUDED.rate_limit_rps, public_key = EXCLUDED.public_key, updated_at = NOW()
       RETURNING device_id, source, external_id, asset_type, status, cert_fingerprint, rate_limit_rps, public_key`,
        [
          d.device_id,
          d.source,
          d.external_id,
          d.asset_type,
          d.status ?? "active",
          d.cert_fingerprint,
          d.rate_limit_rps,
          d.public_key ?? null,
        ],
      );
      const saved = r.rows[0]!;
      await enqueueOutbox(client, [stateChange(Topics.StateChanges, "device.upserted", `device:${saved.device_id}`, saved)]);
      await appendAudit(client, {
        actor: this.actor,
        action: before.rows[0] ? "device.updated" : "device.registered",
        resourceType: "device",
        resourceId: saved.device_id,
        details: auditDetails(saved),
      });
      return saved;
    });
    this.cache.clear(); // changes are rare; entries are keyed by id and by asset
    return device;
  }

  async setStatus(deviceId: string, status: Device["status"]): Promise<boolean> {
    const changed = await withTransaction(this.pool, async (client) => {
      const before = await client.query<{ status: Device["status"] }>("SELECT status FROM devices WHERE device_id = $1 FOR UPDATE", [deviceId]);
      if (!before.rows[0]) return false;
      await client.query("UPDATE devices SET status = $2, updated_at = NOW() WHERE device_id = $1", [deviceId, status]);
      await appendAudit(client, {
        actor: this.actor,
        action: status === "revoked" ? "device.revoked" : "device.reactivated",
        resourceType: "device",
        resourceId: deviceId,
        details: { status, previous_status: before.rows[0].status },
      });
      await enqueueOutbox(client, [
        stateChange(Topics.StateChanges, "device.status_changed", `device:${deviceId}`, { device_id: deviceId, status }),
      ]);
      return true;
    });
    this.cache.clear();
    return changed;
  }

  /**
   * Applies a device change another region made (registration, update, revocation),
   * when it is newer than what this region last made or applied for that device;
   * an older one is dropped ("stale"). Nothing goes back into the outbox. A
   * revocation sets updated_at, so the MQTT bridge here disconnects the device too.
   * A device whose source and vehicle id belong to another device here can't be
   * applied: that throws ReplicationConflict.
   */
  async applyRemote(change: StateChange<Partial<Device>>, origin: string): Promise<RemoteApplyResult> {
    const deviceId = change.entity_id.startsWith("device:") ? change.entity_id.slice("device:".length) : "";
    if (!deviceId) throw new Error(`not a device change: ${change.entity_id}`);
    const actor = `region:${origin}`;
    const replicated = { replicated_from: origin, version: change.at };
    const result = await withTransaction(this.pool, async (client): Promise<RemoteApplyResult> => {
      if (!(await claimRemoteChange(client, change.entity_id, { at: change.at, origin }, false))) return "stale";
      const d = change.data;
      if (change.type === "device.status_changed") {
        if (d.status !== "active" && d.status !== "revoked") throw new Error(`device change ${change.entity_id} has no status`);
        const before = await client.query<{ status: Device["status"] }>("SELECT status FROM devices WHERE device_id = $1 FOR UPDATE", [deviceId]);
        if (!before.rows[0]) return "applied"; // its registration hasn't reached this region; that copy carries the status
        await client.query("UPDATE devices SET status = $2, updated_at = NOW() WHERE device_id = $1", [deviceId, d.status]);
        await appendAudit(client, {
          actor,
          action: d.status === "revoked" ? "device.revoked" : "device.reactivated",
          resourceType: "device",
          resourceId: deviceId,
          details: { ...replicated, status: d.status, previous_status: before.rows[0].status },
        });
        return "applied";
      }
      if (change.type !== "device.upserted") throw new Error(`not a device change type: ${change.type}`);
      if (!d.source || !d.external_id || !d.asset_type) throw new Error(`device change ${change.entity_id} is incomplete`);
      const before = await client.query<{ status: Device["status"] }>("SELECT status FROM devices WHERE device_id = $1 FOR UPDATE", [deviceId]);
      let saved: Device;
      try {
        const r = await client.query<Device>(
          `INSERT INTO devices (device_id, source, external_id, asset_type, status, cert_fingerprint, rate_limit_rps, public_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (device_id) DO UPDATE SET source = EXCLUDED.source, external_id = EXCLUDED.external_id,
             asset_type = EXCLUDED.asset_type, status = EXCLUDED.status, cert_fingerprint = EXCLUDED.cert_fingerprint,
             rate_limit_rps = EXCLUDED.rate_limit_rps, public_key = EXCLUDED.public_key, updated_at = NOW()
           RETURNING device_id, source, external_id, asset_type, status, cert_fingerprint, rate_limit_rps, public_key`,
          [deviceId, d.source, d.external_id, d.asset_type, d.status ?? "active", d.cert_fingerprint ?? null, d.rate_limit_rps ?? null, d.public_key ?? null],
        );
        saved = r.rows[0]!;
      } catch (e) {
        if ((e as { code?: string }).code === "23505") {
          throw new ReplicationConflict(`device ${deviceId}: ${d.source}:${d.external_id} belongs to another device in this region`);
        }
        throw e;
      }
      await appendAudit(client, {
        actor,
        action: before.rows[0] ? "device.updated" : "device.registered",
        resourceType: "device",
        resourceId: deviceId,
        details: { ...auditDetails(saved), ...replicated },
      });
      return "applied";
    });
    if (result === "applied") this.cache.clear();
    return result;
  }

  /** Devices that are not active and changed after `since` (oldest first), for disconnecting them. */
  async notActiveSince(since: Date, limit = 1000): Promise<{ device_id: string; status: Device["status"]; updated_at: Date }[]> {
    return (
      await this.pool.query<{ device_id: string; status: Device["status"]; updated_at: Date }>(
        "SELECT device_id, status, updated_at FROM devices WHERE status <> 'active' AND updated_at > $1 ORDER BY updated_at, device_id LIMIT $2",
        [since, limit],
      )
    ).rows;
  }

  async list(): Promise<Device[]> {
    return (
      await this.pool.query<Device>(
        "SELECT device_id, source, external_id, asset_type, status, cert_fingerprint, rate_limit_rps, public_key FROM devices ORDER BY device_id",
      )
    ).rows;
  }
}
