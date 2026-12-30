import { describe, expect, it } from "vitest";
import { regionFromEnv, remoteStateChangeTopics, remoteVehicleStateTopics, telemetryTopics, topicLayout } from "./index.ts";

describe("regions (plan 16)", () => {
  it("is one region with nothing set", () => {
    expect(regionFromEnv({})).toBeNull();
    expect(telemetryTopics({})).toEqual(["telemetry.raw"]);
    expect(Object.keys(topicLayout({}))).not.toContain("a.telemetry.raw");
  });

  it("reads the local topic and the other regions' copies", () => {
    const env = { MAJID_REGION: "b", MAJID_REGIONS: "a, b ,c" };
    expect(regionFromEnv(env)).toEqual({ region: "b", regions: ["a", "b", "c"] });
    expect(telemetryTopics(env)).toEqual(["telemetry.raw", "a.telemetry.raw", "c.telemetry.raw"]);
    const layout = topicLayout(env);
    expect(layout["a.telemetry.raw"]).toEqual(layout["telemetry.raw"]);
    expect(layout["b.telemetry.raw"]).toBeUndefined();
  });

  it("lists the other regions' vehicle state copies, not the local topic", () => {
    const env = { MAJID_REGION: "b", MAJID_REGIONS: "a,b,c" };
    expect(remoteVehicleStateTopics(env)).toEqual(["a.vehicle.state", "c.vehicle.state"]);
    expect(remoteVehicleStateTopics({})).toEqual([]);
    const layout = topicLayout(env);
    expect(layout["c.vehicle.state"]).toEqual(layout["vehicle.state"]);
    expect(layout["b.vehicle.state"]).toBeUndefined();
    expect(remoteStateChangeTopics(env)).toEqual(["a.state.changes", "c.state.changes"]);
    expect(layout["a.state.changes"]).toEqual(layout["state.changes"]);
  });

  it("refuses a region missing from the list", () => {
    expect(() => regionFromEnv({ MAJID_REGION: "d", MAJID_REGIONS: "a,b" })).toThrow(/not in MAJID_REGIONS/);
  });
});
