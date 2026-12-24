import { describe, expect, it } from "vitest";
import { regionFromEnv, telemetryTopics, topicLayout } from "./index.ts";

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

  it("refuses a region missing from the list", () => {
    expect(() => regionFromEnv({ MAJID_REGION: "d", MAJID_REGIONS: "a,b" })).toThrow(/not in MAJID_REGIONS/);
  });
});
