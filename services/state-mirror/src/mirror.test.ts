import { describe, expect, it } from "vitest";
import { SyncRejected, type VehicleStateChange } from "@majid/edge-sync";
import type { Kafka } from "@majid/kafka";
import { parseStateRecord, StateMirror } from "./mirror.ts";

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
    expect(mirror.stats).toEqual({ records: 4, newChanges: 2, alreadyHad: 1, skipped: 2 });
  });

  it("lets a database error through, so the record comes again", async () => {
    const mirror = new StateMirror({ kafka, topics: ["a.vehicle.state"], sync: { applyRemote: async () => Promise.reject(new Error("connection lost")) } });
    await expect(mirror.handle("a.vehicle.state", record(event))).rejects.toThrow("connection lost");
  });

  it("refuses to start with no other region", async () => {
    await expect(new StateMirror({ kafka, topics: [], sync: { applyRemote: async () => 0 } }).start()).rejects.toThrow(/MAJID_REGION/);
  });
});
