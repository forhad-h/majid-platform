import type { TelemetryEvent } from "@majid/contracts";
import { Fleet } from "@majid/fleet-sim";
import { signPositionEvent, type importSigningKey } from "bayt-al-hikma/signing";
import type { FixBuffer } from "./buffer.ts";

type SigningKey = Awaited<ReturnType<typeof importSigningKey>>;

export interface EdgeIdentity {
  /** The device id: its certificate's common name and the start of every event id. */
  deviceId: string;
  /** As registered for the device at the gateway, which files fixes under it. */
  source: string;
  externalId: string;
  assetType: TelemetryEvent["asset_type"];
}

/**
 * One vehicle's edge agent: records a fix from its (simulated) GNSS, signs it with
 * the device key and stores it in the buffer before anything else, so a fix exists
 * on disk whether or not the network is up. Uploading is the Uploader's job.
 */
export class EdgeAgent {
  private readonly vehicle: Fleet;
  private lastMs: number | null = null;
  recorded = 0;

  constructor(
    private readonly id: EdgeIdentity,
    private readonly key: SigningKey,
    private readonly buffer: FixBuffer,
    start: { lat: number; lon: number } = { lat: 47.3769, lon: 8.5417 },
    seed = 1,
  ) {
    this.vehicle = new Fleet({ size: 1, center: start, seed, blocks: 20 });
  }

  /** Records, signs and stores the fix for time `nowMs`. */
  async record(nowMs: number): Promise<TelemetryEvent> {
    if (this.lastMs !== null) this.vehicle.step(Math.max(0, (nowMs - this.lastMs) / 1000));
    this.lastMs = nowMs;
    const f = this.vehicle.fixes(new Date(nowMs))[0]!;
    const event: TelemetryEvent = {
      schema_version: 1,
      event_id: `${this.id.deviceId}:${this.buffer.nextSeq()}`,
      source: this.id.source,
      external_id: this.id.externalId,
      asset_type: this.id.assetType,
      ts: f.ts,
      lat: f.lat,
      lon: f.lon,
      speed_mps: f.speed_mps,
      heading_deg: f.heading_deg,
      battery_pct: f.battery_pct,
    };
    const signed = await signPositionEvent(event, this.key);
    this.buffer.append([signed]);
    this.recorded += 1;
    return signed;
  }
}
