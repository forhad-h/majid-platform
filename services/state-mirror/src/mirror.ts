/**
 * Merges the vehicle state other regions published (MirrorMaker 2's copies of
 * their `vehicle.state`, such as `b.vehicle.state`) into this region's documents,
 * so a dispatcher or a vehicle sees the same state whichever region it uses.
 * Each record is a region's newly merged Automerge changes for one asset; merging
 * is idempotent (Automerge drops changes it has), so a redelivered record is
 * harmless, and offsets are committed after the merge.
 */
import type { StateChange } from "@majid/db";
import { SyncRejected, type PgEdgeSync, type VehicleStateChange } from "@majid/edge-sync";
import type { Consumer, Kafka } from "@majid/kafka";

export interface StateMirrorLog {
  info(o: object, m?: string): void;
  warn(o: object, m?: string): void;
}

export interface StateMirrorOptions {
  kafka: Kafka;
  sync: Pick<PgEdgeSync, "applyRemote">;
  /** The other regions' copies to read (`remoteVehicleStateTopics()`). */
  topics: string[];
  groupId?: string;
  log?: StateMirrorLog;
}

export interface StateMirrorStats {
  records: number;
  /** Changes this region didn't have yet. */
  newChanges: number;
  /** Records that changed nothing here (already merged, or a copy of a copy). */
  alreadyHad: number;
  /** Records that could not be read or merged; logged and skipped. */
  skipped: number;
}

/** Reads one record's event, or a reason it can't be used. */
export function parseStateRecord(value: Buffer | null): VehicleStateChange | string {
  if (!value) return "empty record";
  let change: StateChange<VehicleStateChange>;
  try {
    change = JSON.parse(value.toString("utf8")) as StateChange<VehicleStateChange>;
  } catch {
    return "not JSON";
  }
  const d = change?.data;
  if (change?.type !== "asset_state.changed" || !d || typeof d.asset_key !== "string" || typeof d.region !== "string" || !Array.isArray(d.changes)) {
    return "not an asset_state.changed event";
  }
  return d;
}

export class StateMirror {
  readonly stats: StateMirrorStats = { records: 0, newChanges: 0, alreadyHad: 0, skipped: 0 };
  private readonly consumer: Consumer;

  constructor(private readonly opts: StateMirrorOptions) {
    this.consumer = opts.kafka.consumer({ groupId: opts.groupId ?? "majid-state-mirror", allowAutoTopicCreation: false });
  }

  get consumerForTests(): Consumer {
    return this.consumer;
  }

  /** Merges one record; exported for tests. A database error throws, so Kafka delivers the record again. */
  async handle(topic: string, value: Buffer | null): Promise<void> {
    this.stats.records += 1;
    const event = parseStateRecord(value);
    if (typeof event === "string") {
      this.stats.skipped += 1;
      this.opts.log?.warn({ topic, why: event }, "vehicle state record skipped");
      return;
    }
    try {
      const added = await this.opts.sync.applyRemote(event);
      if (added > 0) this.stats.newChanges += added;
      else this.stats.alreadyHad += 1;
    } catch (err) {
      if (!(err instanceof SyncRejected)) throw err;
      this.stats.skipped += 1;
      this.opts.log?.warn({ topic, asset_key: event.asset_key, from: event.region, why: err.message }, "vehicle state record skipped");
    }
  }

  async start(): Promise<void> {
    if (this.opts.topics.length === 0) throw new Error("no other regions' vehicle state to mirror (set MAJID_REGION and MAJID_REGIONS)");
    await this.consumer.connect();
    await this.consumer.subscribe({ topics: this.opts.topics, fromBeginning: true });
    await this.consumer.run({ eachMessage: async ({ topic, message }) => this.handle(topic, message.value) });
  }

  async stop(): Promise<void> {
    await this.consumer.disconnect();
  }
}
