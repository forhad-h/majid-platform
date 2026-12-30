import { describe, expect, it } from "vitest";
import { ReplicationConflict } from "@majid/db";
import { SyncRejected, type VehicleStateChange } from "@majid/edge-sync";
import type { Kafka } from "@majid/kafka";
import { parseChange, parseStateRecord, StateMirror } from "./mirror.ts";

const event: VehicleStateChange = { asset_key: "fleet:van-1", region: "a", changes: ["AAA="], heads: ["h"] };
const record = (data: unknown, type = "asset_state.changed") => Buffer.from(JSON.stringify({ type, entity_id: "fleet:van-1", at: "2026-12-30T10:00:00Z", data }));
const kafka = { consumer: () => ({}) } as unknown as Kafka;

describe("state mirror (plan 16, vehicle state)", () => {
  it("reads an asset_state.changed event and refuses anything else", () => {
    expect(parseStateRecord(record(event))).toEqual(event);
    expect(parseStateRecord(null)).toBe("empty record");
    expect(parseStateRecord(Buffer.from("{"))).toBe("not JSON");
    expect(parseStateRecord(record(event, "device.updated"))).toMatch(/not an asset_state/);
    expect(parseStateRecord(record({ ...event, changes: "x" }))).toMatch(/not an asset_state/);
  });

  it("counts new changes and copies it already had, and skips bad records", async () => {
    const answers = [2, 0];
    const applied: VehicleStateChange[] = [];
    const mirror = new StateMirror({
      kafka,
      region: "b",
      topics: ["a.vehicle.state"],
      sync: {
        applyRemote: async (e) => {
          applied.push(e);
          const n = answers.shift();
          if (n === undefined) throw new SyncRejected("bad change");
          return n;
        },
      },
    });
    await mirror.handle("a.vehicle.state", record(event));
    await mirror.handle("a.vehicle.state", record(event));
    await mirror.handle("a.vehicle.state", record(event));
    await mirror.handle("a.vehicle.state", Buffer.from("nope"));
    expect(applied).toHaveLength(3);
    expect(mirror.stats).toEqual({ records: 4, newChanges: 2, alreadyHad: 1, applied: 0, stale: 0, skipped: 2 });
  });

  it("lets a database error through, so the record comes again", async () => {
    const mirror = new StateMirror({ kafka, region: "b", topics: ["a.vehicle.state"], sync: { applyRemote: async () => Promise.reject(new Error("connection lost")) } });
    await expect(mirror.handle("a.vehicle.state", record(event))).rejects.toThrow("connection lost");
  });

  it("applies geofence and device changes from the copy's region, and drops stale ones", async () => {
    const calls: [string, string, string][] = [];
    const results: ("applied" | "stale")[] = ["applied", "stale", "applied"];
    const target = (kind: string) => ({
      applyRemote: async (c: { entity_id: string }, origin: string) => {
        calls.push([kind, c.entity_id, origin]);
        if (c.entity_id === "device:clash") throw new ReplicationConflict("taken");
        return results.shift()!;
      },
    });
    const mirror = new StateMirror({ kafka, region: "b", topics: ["a.state.changes"], sync: { applyRemote: async () => 0 }, geofences: target("geofence"), devices: target("device") });
    const change = (type: string, entity: string, region = "x") => Buffer.from(JSON.stringify({ type, entity_id: entity, at: "2026-12-30T16:00:00.000Z", region, data: {} }));
    await mirror.handle("a.state.changes", change("geofence.created", "geofence:1"));
    await mirror.handle("c.state.changes", change("geofence.updated", "geofence:1"));
    await mirror.handle("a.state.changes", change("device.status_changed", "device:v1"));
    await mirror.handle("a.state.changes", change("device.upserted", "device:clash"));
    await mirror.handle("a.state.changes", change("alert.something", "x:1"));
    await mirror.handle("a.state.changes", Buffer.from('{"type":"geofence.created"}'));
    // The origin is the copy's region (a or c), not what the event says (x).
    expect(calls).toEqual([
      ["geofence", "geofence:1", "a"],
      ["geofence", "geofence:1", "c"],
      ["device", "device:v1", "a"],
      ["device", "device:clash", "a"],
    ]);
    expect(mirror.stats).toMatchObject({ records: 6, applied: 2, stale: 1, skipped: 3 });
    expect(parseChange(Buffer.from('{"type":"t","entity_id":"e","at":"soon"}'))).toBe("not a state change event");
  });

  it("refuses to start with no other region", async () => {
    await expect(new StateMirror({ kafka, region: "b", topics: [], sync: { applyRemote: async () => 0 } }).start()).rejects.toThrow(/MAJID_REGION/);
  });
});
