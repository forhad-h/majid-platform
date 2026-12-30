import { describe, expect, it } from "vitest";
import { TELEMETRY_PROTO } from "@majid/contracts";
import { fakeRegistry } from "./fake-registry.ts";
import { registerTelemetrySchema, schemaRegistryLeaderFromEnv, TELEMETRY_SUBJECT } from "./schema.ts";

describe("registerTelemetrySchema", () => {
  it("registers in this region's registry when there is no leader", async () => {
    const local = fakeRegistry();
    expect(await registerTelemetrySchema(local.client)).toBe(1);
    expect(local.config.get(TELEMETRY_SUBJECT)).toBe("BACKWARD");
  });

  it("registers at the leader and copies the leader's id into this region's registry", async () => {
    const leader = fakeRegistry("http://leader");
    const local = fakeRegistry("http://local");
    await leader.client.register("other-value", { schema: "x" }); // the leader's next id is 2
    await local.client.register("local-only-value", { schema: "y" }); // this region's would be 2 too
    local.state.nextId = 5;
    const id = await registerTelemetrySchema(local.client, leader.client);
    expect(id).toBe(2);
    expect(local.subjects.get(TELEMETRY_SUBJECT)).toEqual([{ id: 2, version: 1, schema: TELEMETRY_PROTO, schemaType: "PROTOBUF" }]);
    expect(local.config.get(TELEMETRY_SUBJECT)).toBe("BACKWARD");
    // Registering again is idempotent everywhere.
    expect(await registerTelemetrySchema(local.client, leader.client)).toBe(2);
    expect(local.subjects.get(TELEMETRY_SUBJECT)).toHaveLength(1);
  });

  it("takes the id from this region's copy while the leader is down", async () => {
    const leader = fakeRegistry("http://leader");
    const local = fakeRegistry("http://local");
    await leader.client.register("other-value", { schema: "x" });
    await registerTelemetrySchema(local.client, leader.client);
    leader.state.down = true;
    expect(await registerTelemetrySchema(local.client, leader.client)).toBe(2);
  });

  it("refuses an id only this region would know when the leader is down and nothing was copied", async () => {
    const leader = fakeRegistry("http://leader");
    const local = fakeRegistry("http://local");
    leader.state.down = true;
    await expect(registerTelemetrySchema(local.client, leader.client)).rejects.toThrow(/leader schema registry \(http:\/\/leader\) is unreachable/);
    expect(local.subjects.size).toBe(0);
  });

  it("refuses when this region already holds the subject under another id", async () => {
    const leader = fakeRegistry("http://leader");
    const local = fakeRegistry("http://local");
    await leader.client.register("other-value", { schema: "x" });
    await local.client.register(TELEMETRY_SUBJECT, { schema: TELEMETRY_PROTO, schemaType: "PROTOBUF" }); // id 1 here, 2 at the leader
    await expect(registerTelemetrySchema(local.client, leader.client)).rejects.toThrow(/holds telemetry.raw-value differently/);
  });
});

describe("schemaRegistryLeaderFromEnv", () => {
  it("is set only where SCHEMA_REGISTRY_LEADER_URL is", () => {
    expect(schemaRegistryLeaderFromEnv({})).toBeUndefined();
    expect(schemaRegistryLeaderFromEnv({ SCHEMA_REGISTRY_LEADER_URL: "http://sr-a:8081/" })?.url).toBe("http://sr-a:8081");
  });
});
