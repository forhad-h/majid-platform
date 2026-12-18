import { describe, expect, it } from "vitest";
import {
  assetKey,
  decodeTelemetryMessage,
  encodeTelemetryMessage,
  parseTelemetryEvent,
  type TelemetryEvent,
} from "./index.ts";

const valid: TelemetryEvent = {
  schema_version: 1,
  event_id: "opensky:4b1815:1766073600",
  source: "opensky",
  external_id: "4b1815",
  asset_type: "aircraft",
  callsign: "SWR123",
  ts: "2026-12-18T16:00:00Z",
  lat: 47.45,
  lon: 8.56,
  speed_mps: 120.5,
  heading_deg: 270,
  altitude_m: 3000,
};

describe("telemetry contract", () => {
  it("accepts a valid event and round-trips through the wire format", () => {
    expect(parseTelemetryEvent(valid)).toEqual({ ok: true, event: valid });
    expect(decodeTelemetryMessage(encodeTelemetryMessage(valid))).toEqual({ ok: true, event: valid });
  });

  it("builds the per-asset partition key", () => {
    expect(assetKey(valid)).toBe("opensky:4b1815");
  });

  it.each([
    ["latitude out of range", { lat: 91 }, "lat"],
    ["longitude out of range", { lon: -181 }, "lon"],
    ["negative speed", { speed_mps: -1 }, "speed_mps"],
    ["bad timestamp", { ts: "yesterday" }, "ts"],
    ["unknown asset type", { asset_type: "submarine" }, "asset_type"],
    ["non-slug source", { source: "Open Sky" }, "source"],
    ["unknown field", { colour: "red" }, "(root)"],
    ["NaN latitude", { lat: Number.NaN }, "lat"],
  ])("rejects %s", (_name, patch, path) => {
    const r = parseTelemetryEvent({ ...valid, ...patch });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(path);
  });

  it("reports undecodable payloads", () => {
    expect(decodeTelemetryMessage(null)).toEqual({ ok: false, error: "empty message value" });
    const r = decodeTelemetryMessage(Buffer.from("{not json"));
    expect(r.ok).toBe(false);
  });
});
