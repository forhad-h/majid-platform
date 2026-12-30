/**
 * The HTTP gateway's per-fix checks, for fixes that arrive over MQTT. A vehicle's
 * topic names it (`fleet/<external id>/telemetry`), so the bridge looks the device
 * up by source and external id:
 *   - a revoked device's fixes are refused, whoever published them;
 *   - a device with a public key must sign every fix (Ed25519, bayt-al-hikma's
 *     signing), and the signature must verify, as at the gateway.
 * Vehicles that aren't registered (the dev simulator's fleet) pass unchecked; on the
 * device listener only registered devices can connect at all.
 *
 * The device signs the event as the bridge forms it: `source` (the bridge's, by
 * default `fleet-mqtt`), `external_id` from the topic, `asset_type` (default
 * `vehicle`) and `event_id` (sent, or `<source>:<id>:<ts in ms>`).
 */
import type { TelemetryEvent } from "@majid/contracts";
import type { Device } from "@majid/devices";
import { importVerifyKey, verifyPositionEvent } from "bayt-al-hikma/signing";

export interface AssetDevices {
  forAsset(source: string, externalId: string): Promise<Device | null>;
}

export interface FixVerifierOptions {
  /** While the registry can't be read, retry this often (ms, default 1 s)... */
  retryMs?: number;
  /** ...for this long, then refuse the fix to the dead-letter topic (default 30 s). */
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

type VerifyKey = Awaited<ReturnType<typeof importVerifyKey>>;

export class FixVerifier {
  readonly stats = { checked: 0, signed: 0, refused: 0, registryErrors: 0 };
  private readonly keys = new Map<string, Promise<VerifyKey>>();
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly devices: AssetDevices,
    private readonly opts: FixVerifierOptions = {},
  ) {
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Null when the fix may go on, else why not (for the dead-letter topic). */
  async check(event: TelemetryEvent): Promise<string | null> {
    this.stats.checked += 1;
    const device = await this.lookup(event);
    if (typeof device === "string") return this.refuse(device);
    if (!device) return null;
    if (device.status !== "active") return this.refuse(`device ${device.device_id} is ${device.status}`);
    if (!device.public_key) return null;
    if (!event.signature) return this.refuse(`signature: device ${device.device_id} signs its fixes, and this one has no signature`);
    let key: VerifyKey;
    try {
      key = await this.keyFor(device.public_key);
    } catch {
      return this.refuse(`signature: device ${device.device_id} has an unreadable public key`);
    }
    if (!(await verifyPositionEvent(event, key))) return this.refuse(`signature: does not verify with device ${device.device_id}'s key`);
    this.stats.signed += 1;
    return null;
  }

  private async lookup(event: TelemetryEvent): Promise<Device | null | string> {
    const deadline = Date.now() + (this.opts.maxWaitMs ?? 30_000);
    for (;;) {
      try {
        return await this.devices.forAsset(event.source, event.external_id);
      } catch {
        this.stats.registryErrors += 1;
        if (Date.now() >= deadline) return "device registry unavailable: could not check the fix";
        await this.sleep(this.opts.retryMs ?? 1000);
      }
    }
  }

  private keyFor(publicKey: string): Promise<VerifyKey> {
    const hit = this.keys.get(publicKey);
    if (hit) return hit;
    if (this.keys.size > 10_000) this.keys.clear();
    const k = importVerifyKey(publicKey);
    k.catch(() => this.keys.delete(publicKey));
    this.keys.set(publicKey, k);
    return k;
  }

  private refuse(reason: string): string {
    this.stats.refused += 1;
    return reason;
  }
}
