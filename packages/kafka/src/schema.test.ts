import { describe, expect, it } from "vitest";
import { TELEMETRY_PROTO } from "@majid/contracts";
import { idBlock } from "bayt-al-hikma/schema-registry";
import { fakeRegistry } from "./fake-registry.ts";
import { registerSchema, registerTelemetrySchema, schemaRegistriesFromEnv, TELEMETRY_SUBJECT, type RegionRegistry } from "./schema.ts";

/** Three regions' registries, a first; `here` is this region's. */
function regions(here: "a" | "b" | "c") {
  const regs = { a: fakeRegistry("http://a"), b: fakeRegistry("http://b"), c: fakeRegistry("http://c") };
  const list: RegionRegistry[] = (["a", "b", "c"] as const).map((r, i) => ({ region: r, client: regs[r].client, block: idBlock(i), local: r === here }));
  return { regs, list, local: regs[here] };
}

describe("registerTelemetrySchema", () => {
  it("registers in this region's registry when there is one region", async () => {
    const local = fakeRegistry();
    expect(await registerTelemetrySchema(local.client)).toBe(1);
    expect(local.config.get(TELEMETRY_SUBJECT)).toBe("BACKWARD");
  });

  it("registers at the first region in the order and copies its id here", async () => {
    const { regs, list, local } = regions("b");
    await regs.b.client.importVersion("local-only-value", { schema: "y", id: 1_000_001, version: 1 }); // from b's own block
    expect(await registerTelemetrySchema(local.client, list)).toBe(1);
    expect(local.subjects.get(TELEMETRY_SUBJECT)).toEqual([{ id: 1, version: 1, schema: TELEMETRY_PROTO, schemaType: "PROTOBUF" }]);
    expect(regs.a.config.get(TELEMETRY_SUBJECT)).toBe("BACKWARD");
    expect(await registerTelemetrySchema(local.client, list)).toBe(1);
  });

  it("keeps the id this region holds while the first region is down", async () => {
    const { regs, list, local } = regions("b");
    await registerTelemetrySchema(local.client, list);
    regs.a.state.down = true;
    expect(await registerSchema(local.client, TELEMETRY_SUBJECT, { schema: TELEMETRY_PROTO, schemaType: "PROTOBUF" }, "BACKWARD", list)).toEqual({ id: 1 });
    expect(regs.b.subjects.get(TELEMETRY_SUBJECT)).toHaveLength(1);
  });

  it("registers a new schema in the next region, with an id from its block, when the first is down", async () => {
    const { regs, list, local } = regions("c");
    regs.a.state.down = true;
    const r = await registerSchema(local.client, "alerts-value", { schema: "a1", schemaType: "PROTOBUF" }, "BACKWARD", list);
    expect(r).toEqual({ id: 1_000_001, registeredIn: "b" });
    expect(regs.b.subjects.get("alerts-value")![0]!.id).toBe(1_000_001);
    expect(local.subjects.get("alerts-value")![0]!.id).toBe(1_000_001);
    // With b down too, c registers in its own block.
    regs.b.state.down = true;
    expect(await registerSchema(local.client, "other-value", { schema: "o" }, "BACKWARD", list)).toEqual({ id: 2_000_001, registeredIn: "c" });
    regs.c.state.down = true;
    await expect(registerSchema(local.client, "x-value", { schema: "x" }, "BACKWARD", list)).rejects.toThrow(/no region's schema registry answered/);
  });

  it("refuses when this region holds the subject differently from the region that registered it", async () => {
    const { regs, list, local } = regions("b");
    await regs.a.client.register("other-value", { schema: "x" }); // a's next id is 2
    await regs.b.client.register(TELEMETRY_SUBJECT, { schema: TELEMETRY_PROTO, schemaType: "PROTOBUF" }); // id 1 here
    await expect(registerTelemetrySchema(local.client, list)).rejects.toThrow(/holds telemetry.raw-value differently from region a/);
  });
});

describe("schemaRegistriesFromEnv", () => {
  it("reads the regions in order, this region's from SCHEMA_REGISTRY_URL", () => {
    expect(schemaRegistriesFromEnv({})).toBeUndefined();
    const list = schemaRegistriesFromEnv({ SCHEMA_REGISTRIES: "a=http://sr-a:8081, b=http://sr-b:8081", MAJID_REGION: "b", SCHEMA_REGISTRY_URL: "http://local:8081" })!;
    expect(list.map((r) => [r.region, r.client.url, r.block.first, r.local])).toEqual([
      ["a", "http://sr-a:8081", 1, false],
      ["b", "http://local:8081", 1_000_001, true],
    ]);
    expect(() => schemaRegistriesFromEnv({ SCHEMA_REGISTRIES: "a=http://x", MAJID_REGION: "z" })).toThrow(/does not list this region/);
  });
});
