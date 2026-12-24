import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { telemetryTopics } from "@majid/kafka";
import { composeMirrorConfig, PORTS, REGIONS, regionEnv } from "./topology.ts";

describe("local regions (plan 16)", () => {
  it("keeps infra/compose/regions/mm2.properties in step with the topology", () => {
    const committed = readFileSync(new URL("../../infra/compose/regions/mm2.properties", import.meta.url), "utf8");
    expect(committed, "run: node --import tsx scripts/regions/topology.ts > infra/compose/regions/mm2.properties").toBe(composeMirrorConfig());
  });

  it("gives each region its own ports, database and Redis database", () => {
    const envs = REGIONS.map((r) => regionEnv(r));
    for (const key of ["KAFKA_BROKERS", "DATABASE_URL", "REDIS_URL", "SCHEMA_REGISTRY_URL"]) {
      expect(new Set(envs.map((e) => e[key])).size).toBe(REGIONS.length);
    }
    expect(new Set(REGIONS.map((r) => PORTS[r].gateway)).size).toBe(REGIONS.length);
    expect(telemetryTopics(regionEnv("c"))).toEqual(["telemetry.raw", "a.telemetry.raw", "b.telemetry.raw"]);
  });
});
