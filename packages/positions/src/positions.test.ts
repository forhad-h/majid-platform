import { describe, expect, it } from "vitest";
import type { TelemetryEvent } from "@majid/contracts";
import { latLngToCellBigInt } from "bayt-al-hikma/h3";
import { fixFromEvent, newestPerAsset } from "./fix.ts";
import { positionKeys } from "./cache.ts";
import { chunk, decodeUpdate, encodeUpdate } from "./updates.ts";

const event: TelemetryEvent = {
  schema_version: 1,
  event_id: "e1",
  source: "opensky",
  external_id: "4b1805",
  asset_type: "aircraft",
  callsign: "SWR12",
  ts: "2026-12-18T16:00:00+01:00",
  lat: 47.45,
  lon: 8.56,
  speed_mps: 120,
  heading_deg: 270,
};

describe("fixFromEvent", () => {
  it("keys by source:external_id, normalises time to UTC and adds the H3 cell", () => {
    const f = fixFromEvent(event, 8);
    expect(f).toMatchObject({
      asset_key: "opensky:4b1805",
      asset_id: null,
      ts: "2026-12-18T15:00:00.000Z",
      altitude_m: null,
      callsign: "SWR12",
    });
    expect(f.h3_cell).toBe(latLngToCellBigInt(47.45, 8.56, 8).toString());
  });
});

describe("newestPerAsset", () => {
  it("keeps one fix per asset, the newest", () => {
    const a = fixFromEvent(event, 8);
    const b = { ...a, ts: "2026-12-18T15:00:05.000Z", lat: 47.5 };
    const c = { ...a, asset_key: "opensky:other" };
    expect(newestPerAsset([b, a, c])).toEqual([b, c]);
  });
});

describe("update messages", () => {
  it("round-trips and drops malformed fixes", () => {
    const f = fixFromEvent(event, 8);
    const raw = encodeUpdate([f], new Date("2026-12-18T16:00:00Z"));
    expect(decodeUpdate(raw)).toEqual({ v: 1, at: "2026-12-18T16:00:00.000Z", fixes: [f] });
    expect(decodeUpdate(JSON.stringify({ v: 1, fixes: [f, { asset_key: 1 }] }))?.fixes).toEqual([f]);
    expect(decodeUpdate("not json")).toBeNull();
    expect(decodeUpdate(JSON.stringify({ v: 2, fixes: [] }))).toBeNull();
  });

  it("chunks lists", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 2)).toEqual([]);
  });
});

describe("positionKeys", () => {
  it("puts the cache keys in one cluster slot", () => {
    const k = positionKeys("t:");
    for (const key of [k.geo, k.ts, k.last]) expect(key).toContain("{pos}");
    expect(k.channel).toBe("t:pos:updates");
  });
});
