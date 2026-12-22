import { describe, expect, it } from "vitest";
import {
  assetKey,
  decodeTelemetryMessage,
  encodeTelemetryMessage,
  encodeTelemetryMessageV2,
  parseTelemetryEvent,
  telemetryEncoder,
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
    ["unknown field", { colour: "red" }, "colour"],
    ["NaN latitude", { lat: Number.NaN }, "lat"],
  ])("rejects %s", (_name, patch, path) => {
    const r = parseTelemetryEvent({ ...valid, ...patch });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(path);
  });

  it("reports undecodable payloads", () => {
    expect(decodeTelemetryMessage(null).ok).toBe(false);
    const r = decodeTelemetryMessage(Buffer.from("{not json"));
    expect(r.ok).toBe(false);
  });
});

describe("telemetry v2 (Protobuf) on the topic", () => {
  it("decodes framed v2 and plain v1 with the same function", () => {
    const v2 = encodeTelemetryMessageV2(valid, 7);
    expect(v2[0]).toBe(0);
    expect(v2.readUInt32BE(1)).toBe(7);
    expect(decodeTelemetryMessage(v2)).toEqual({ ok: true, event: { ...valid, ts: "2026-12-18T16:00:00.000Z" } });
    expect(decodeTelemetryMessage(encodeTelemetryMessage(valid))).toEqual({ ok: true, event: valid });
  });

  it("is less than half the size of the JSON message", () => {
    expect(encodeTelemetryMessageV2(valid, 1).length).toBeLessThan(encodeTelemetryMessage(valid).length / 2);
  });

  it("picks the encoder by encoding", () => {
    expect(telemetryEncoder("json")(valid)[0]).toBe("{".charCodeAt(0));
    expect(telemetryEncoder("protobuf", 3)(valid).readUInt32BE(1)).toBe(3);
    expect(() => telemetryEncoder("protobuf", undefined as unknown as number)).toThrow();
  });

  it("rejects a bad frame, another message index, or a corrupt payload", () => {
    expect(decodeTelemetryMessage(Buffer.from([0, 0, 0, 0, 1])).ok).toBe(false);
    const otherMessage = Buffer.concat([Buffer.from([0, 0, 0, 0, 1, 2, 2]), Buffer.from([8, 1])]);
    const r = decodeTelemetryMessage(otherMessage);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("message index");
    expect(decodeTelemetryMessage(Buffer.from([0, 0, 0, 0, 1, 0, 0xff, 0xff])).ok).toBe(false);
  });
});
