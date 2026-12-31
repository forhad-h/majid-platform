/**
 * Applies what the other regions published, from MirrorMaker 2's copies of their
 * topics, so a dispatcher or a vehicle sees the same state whichever region it uses:
 *
 * - `<region>.vehicle.state`: a region's newly merged Automerge changes for one
 *   asset, merged here (idempotent: Automerge drops changes it has).
 * - `<region>.state.changes`: geofence and device changes, applied when newer than
 *   what this region last made or applied for that record (last writer wins).
 *
 * Nothing applied here is published again, so copies never loop. A redelivered
 * record is harmless, and offsets are committed after the database write.
 */
import { Topics } from "@majid/contracts";
import { ReplicationConflict, type RemoteApplyResult, type StateChange } from "@majid/db";
import type { PgDeviceRegistry } from "@majid/devices";
import { SyncRejected, type PgEdgeSync, type VehicleStateChange } from "@majid/edge-sync";
import type { PgGeofenceStore } from "@majid/geofences";
import type { Consumer, Kafka } from "@majid/kafka";
import { exitOnConsumerCrash } from "@majid/kafka";
import { sourceRegionOf } from "bayt-al-hikma/failover";

export interface StateMirrorLog {
  info(o: object, m?: string): void;
  warn(o: object, m?: string): void;
}

export interface StateMirrorOptions {
  /** End the process if the consumer stops for good (services set it; tests don't). */
  exitOnCrash?: boolean;
  kafka: Kafka;
  /** This region's name (for the origin of each copy). */
  region: string;
  sync: Pick<PgEdgeSync, "applyRemote">;
  geofences?: Pick<PgGeofenceStore, "applyRemote">;
  devices?: Pick<PgDeviceRegistry, "applyRemote">;
  /** The other regions' copies to read (`remoteVehicleStateTopics()` and `remoteStateChangeTopics()`). */
  topics: string[];
  groupId?: string;
  log?: StateMirrorLog;
}

export interface StateMirrorStats {
  records: number;
  /** Vehicle state changes this region didn't have yet. */
  newChanges: number;
  /** Vehicle state records that changed nothing here (already merged). */
  alreadyHad: number;
  /** Geofence and device changes applied here. */
  applied: number;
  /** Geofence and device changes older than what this region holds; dropped. */
  stale: number;
  /** Records that could not be read or applied; logged and skipped. */
  skipped: number;
}

/** Reads one vehicle state record's event, or a reason it can't be used. */
export function parseStateRecord(value: Buffer | null): VehicleStateChange | string {
  const change = parseChange(value);
  if (typeof change === "string") return change;
  const d = change.data as VehicleStateChange | undefined;
  if (change.type !== "asset_state.changed" || !d || typeof d.asset_key !== "string" || typeof d.region !== "string" || !Array.isArray(d.changes)) {
    return "not an asset_state.changed event";
  }
  return d;
}

/** Reads one `state.changes` event, or a reason it can't be used. */
export function parseChange(value: Buffer | null): StateChange | string {
  if (!value) return "empty record";
  let change: StateChange;
  try {
    change = JSON.parse(value.toString("utf8")) as StateChange;
  } catch {
    return "not JSON";
  }
  if (!change || typeof change.type !== "string" || typeof change.entity_id !== "string" || typeof change.at !== "string" || Number.isNaN(Date.parse(change.at))) {
    return "not a state change event";
  }
  return change;
}

export class StateMirror {
  readonly stats: StateMirrorStats = { records: 0, newChanges: 0, alreadyHad: 0, applied: 0, stale: 0, skipped: 0 };
  private readonly consumer: Consumer;

  constructor(private readonly opts: StateMirrorOptions) {
    this.consumer = opts.kafka.consumer({ groupId: opts.groupId ?? "majid-state-mirror", allowAutoTopicCreation: false });
  }

  get consumerForTests(): Consumer {
    return this.consumer;
  }

  private skip(topic: string, why: string, extra: object = {}): void {
    this.stats.skipped += 1;
    this.opts.log?.warn({ topic, why, ...extra }, "replicated record skipped");
  }

  /** Applies one record; exported for tests. A database error throws, so Kafka delivers the record again. */
  async handle(topic: string, value: Buffer | null): Promise<void> {
    this.stats.records += 1;
    if (topic.endsWith(`.${Topics.StateChanges}`)) return this.handleChange(topic, value);
    const event = parseStateRecord(value);
    if (typeof event === "string") return this.skip(topic, event);
    try {
      const added = await this.opts.sync.applyRemote(event);
      if (added > 0) this.stats.newChanges += added;
      else this.stats.alreadyHad += 1;
    } catch (err) {
      if (!(err instanceof SyncRejected)) throw err;
      this.skip(topic, err.message, { asset_key: event.asset_key, from: event.region });
    }
  }

  private async handleChange(topic: string, value: Buffer | null): Promise<void> {
    const change = parseChange(value);
    if (typeof change === "string") return this.skip(topic, change);
    // The copy's topic says where it was made, whatever the event claims.
    const origin = sourceRegionOf(topic, Topics.StateChanges, this.opts.region);
    const target = change.type.startsWith("geofence.") ? this.opts.geofences : change.type.startsWith("device.") ? this.opts.devices : undefined;
    if (!target) return this.skip(topic, `not replicated: ${change.type}`, { entity: change.entity_id });
    let result: RemoteApplyResult;
    try {
      result = await target.applyRemote(change as never, origin);
    } catch (err) {
      if (!(err instanceof ReplicationConflict)) throw err;
      return this.skip(topic, err.message, { entity: change.entity_id, from: origin });
    }
    if (result === "applied") this.stats.applied += 1;
    else this.stats.stale += 1;
  }

  async start(): Promise<void> {
    if (this.opts.topics.length === 0) throw new Error("no other regions to mirror (set MAJID_REGION and MAJID_REGIONS)");
    await this.consumer.connect();
    if (this.opts.exitOnCrash) exitOnConsumerCrash(this.consumer, "state-mirror");
    await this.consumer.subscribe({ topics: this.opts.topics, fromBeginning: true });
    await this.consumer.run({ eachMessage: async ({ topic, message }) => this.handle(topic, message.value) });
  }

  async stop(): Promise<void> {
    await this.consumer.disconnect();
  }
}
