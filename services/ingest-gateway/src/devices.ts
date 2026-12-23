import { Topics } from "@majid/contracts";
import { enqueueOutbox, stateChange, withTransaction, type Pool } from "@majid/db";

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

/** The `devices` table, with a short cache so a busy device costs no query per request. */
export class PgDeviceRegistry implements DeviceRegistry {
  private readonly cache = new Map<string, { device: Device | null; until: number }>();

  constructor(
    private readonly pool: Pool,
    private readonly cacheMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {}

  async get(deviceId: string): Promise<Device | null> {
    const hit = this.cache.get(deviceId);
    if (hit && hit.until > this.now()) return hit.device;
    const r = await this.pool.query<Device>(
      `SELECT device_id, source, external_id, asset_type, status, cert_fingerprint, rate_limit_rps, public_key
       FROM devices WHERE device_id = $1`,
      [deviceId],
    );
    const device = r.rows[0] ?? null;
    if (this.cache.size > 100_000) this.cache.clear();
    this.cache.set(deviceId, { device, until: this.now() + this.cacheMs });
    return device;
  }

  /** Registry changes also write a `state.changes` event to the outbox, in the same transaction. */
  async upsert(d: Omit<Device, "status"> & { status?: Device["status"] }): Promise<Device> {
    const device = await withTransaction(this.pool, async (client) => {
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
      return saved;
    });
    this.cache.delete(d.device_id);
    return device;
  }

  async setStatus(deviceId: string, status: Device["status"]): Promise<boolean> {
    const changed = await withTransaction(this.pool, async (client) => {
      const r = await client.query("UPDATE devices SET status = $2, updated_at = NOW() WHERE device_id = $1", [deviceId, status]);
      if ((r.rowCount ?? 0) === 0) return false;
      await enqueueOutbox(client, [
        stateChange(Topics.StateChanges, "device.status_changed", `device:${deviceId}`, { device_id: deviceId, status }),
      ]);
      return true;
    });
    this.cache.delete(deviceId);
    return changed;
  }

  async list(): Promise<Device[]> {
    return (
      await this.pool.query<Device>(
        "SELECT device_id, source, external_id, asset_type, status, cert_fingerprint, rate_limit_rps, public_key FROM devices ORDER BY device_id",
      )
    ).rows;
  }
}
