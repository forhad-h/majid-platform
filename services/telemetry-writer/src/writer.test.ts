import { describe, expect, it } from "vitest";
import { encodeTelemetryMessage, type TelemetryEvent } from "@majid/contracts";
import type { KafkaMessage } from "@majid/kafka";
import { decodeBatch } from "./decode.ts";
import { AssetCache, assetsToUpsert } from "./repository.ts";

const ev = (over: Partial<TelemetryEvent> = {}): TelemetryEvent => ({
  schema_version: 1,
  event_id: "e1",
  source: "opensky",
  external_id: "abc123",
  asset_type: "aircraft",
  callsign: "DLH1",
  ts: "2026-12-18T16:00:00Z",
  lat: 47,
  lon: 8,
  ...over,
});

const msg = (value: Buffer | null, offset = "0"): KafkaMessage =>
  ({ key: null, value, offset, timestamp: "0", attributes: 0, headers: {} }) as unknown as KafkaMessage;

describe("decodeBatch", () => {
  it("splits valid events from DLQ-bound messages", () => {
    const out = decodeBatch([
      msg(encodeTelemetryMessage(ev())),
      msg(Buffer.from("garbage"), "1"),
      msg(encodeTelemetryMessage({ ...ev(), lat: 123 } as TelemetryEvent), "2"),
    ]);
    expect(out.valid).toHaveLength(1);
    expect(out.validMessages.map((m) => m.offset)).toEqual(["0"]);
    expect(out.invalid.map((i) => i.message.offset)).toEqual(["1", "2"]);
    expect(out.invalid[1]!.error).toContain("lat");
  });
});

describe("assetsToUpsert", () => {
  it("upserts each unknown asset once, using its newest fix", () => {
    const cache = new AssetCache();
    const pending = assetsToUpsert(
      [ev({ ts: "2026-12-18T16:00:10Z", callsign: "NEW" }), ev({ ts: "2026-12-18T16:00:00Z", callsign: "OLD" })],
      cache,
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]!.callsign).toBe("NEW");
  });

  it("skips cached assets unless the callsign changed", () => {
    const cache = new AssetCache();
    cache.set("opensky:abc123", { id: "x", callsign: "DLH1" });
    expect(assetsToUpsert([ev()], cache)).toHaveLength(0);
    expect(assetsToUpsert([ev({ callsign: null })], cache)).toHaveLength(0);
    expect(assetsToUpsert([ev({ callsign: "DLH2" })], cache)).toHaveLength(1);
  });

  it("bounds the cache", () => {
    const cache = new AssetCache(2);
    cache.set("a", { id: "1", callsign: null });
    cache.set("b", { id: "2", callsign: null });
    cache.set("c", { id: "3", callsign: null });
    expect(cache.size).toBe(2);
    expect(cache.get("a")).toBeUndefined();
  });
});
