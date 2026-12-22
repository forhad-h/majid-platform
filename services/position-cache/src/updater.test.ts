import { describe, expect, it } from "vitest";
import { encodeTelemetryMessage, type TelemetryEvent } from "@majid/contracts";
import type { KafkaMessage } from "@majid/kafka";
import { loadConfig } from "./config.ts";
import { fixesFromMessages } from "./updater.ts";

const ev = (external_id: string, ts: string, lat = 47): TelemetryEvent => ({
  schema_version: 1,
  event_id: `${external_id}:${ts}`,
  source: "sim",
  external_id,
  asset_type: "vehicle",
  ts,
  lat,
  lon: 8,
});
const msg = (value: Buffer | null): KafkaMessage =>
  ({ key: null, value, timestamp: "0", attributes: 0, offset: "0", headers: {} }) as KafkaMessage;

describe("fixesFromMessages", () => {
  it("keeps the newest fix per asset and counts invalid messages", () => {
    const r = fixesFromMessages(
      [
        msg(encodeTelemetryMessage(ev("a", "2026-12-18T16:00:05Z", 47.2))),
        msg(encodeTelemetryMessage(ev("a", "2026-12-18T16:00:00Z", 47.1))),
        msg(encodeTelemetryMessage(ev("b", "2026-12-18T16:00:00Z"))),
        msg(Buffer.from("{}")),
        msg(null),
      ],
      8,
    );
    expect(r.invalid).toBe(2);
    expect(r.fixes.map((f) => [f.asset_key, f.lat])).toEqual([
      ["sim:a", 47.2],
      ["sim:b", 47],
    ]);
  });
});

describe("loadConfig", () => {
  it("has defaults and starts new groups at the newest messages", () => {
    expect(loadConfig({})).toMatchObject({ groupId: "position-cache", fromBeginning: false, retentionSeconds: 3600, h3Resolution: 8, warmFromDatabase: true });
    expect(loadConfig({ POSITION_CACHE_WARM: "false" }).warmFromDatabase).toBe(false);
  });

  it("rejects bad numbers", () => {
    expect(() => loadConfig({ POSITION_RETENTION_SECONDS: "5" })).toThrow();
    expect(() => loadConfig({ H3_RESOLUTION: "16" })).toThrow();
  });
});
