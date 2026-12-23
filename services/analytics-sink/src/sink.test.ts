import { describe, expect, it } from "vitest";
import { encodeTelemetryMessage, encodeTelemetryMessageV2, type TelemetryEvent } from "@majid/contracts";
import { splitStatements } from "@majid/analytics";
import { toRows } from "./sink.ts";

const e: TelemetryEvent = {
  schema_version: 1,
  event_id: "opensky:4b1815:1",
  source: "opensky",
  external_id: "4b1815",
  asset_type: "aircraft",
  callsign: "SWR123",
  ts: "2026-12-22T10:00:00.000Z",
  lat: 47.45,
  lon: 8.56,
  speed_mps: 120,
};

describe("analytics sink", () => {
  it("turns v1 and v2 messages into ClickHouse rows and skips bad ones", () => {
    const { rows, skipped } = toRows([encodeTelemetryMessage(e), encodeTelemetryMessageV2(e, 1), Buffer.from("{bad"), null], 8);
    expect(skipped).toBe(2);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      ts: "2026-12-22T10:00:00.000Z",
      source: "opensky",
      external_id: "4b1815",
      asset_type: "aircraft",
      callsign: "SWR123",
      lat: 47.45,
      lon: 8.56,
      speed_mps: 120,
      heading_deg: null,
      altitude_m: null,
      h3_cell: rows[1]!.h3_cell,
      event_id: "opensky:4b1815:1",
    });
    expect(BigInt(rows[0]!.h3_cell) > 0n).toBe(true);
  });

  it("splits a migration file into statements", () => {
    expect(splitStatements("-- note\nCREATE TABLE a (x UInt8);\n\nCREATE VIEW b AS\nSELECT 1;\n")).toEqual(["CREATE TABLE a (x UInt8)", "CREATE VIEW b AS\nSELECT 1"]);
  });
});
