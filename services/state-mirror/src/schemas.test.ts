import { describe, expect, it } from "vitest";
import { fakeRegistry } from "../../../packages/kafka/src/fake-registry.ts";
import { SchemaCopier } from "./schemas.ts";

const quiet = () => {
  const lines: { level: string; msg?: string; obj: object }[] = [];
  return {
    lines,
    info: (obj: object, msg?: string) => lines.push({ level: "info", msg, obj }),
    warn: (obj: object, msg?: string) => lines.push({ level: "warn", msg, obj }),
  };
};

describe("SchemaCopier", () => {
  it("copies the leader's schemas with their ids, keeps its copy while the leader is down, and catches up", async () => {
    const leader = fakeRegistry("http://leader");
    const local = fakeRegistry("http://local");
    await leader.client.register("telemetry.raw-value", { schema: "v2", schemaType: "PROTOBUF" });
    const log = quiet();
    const copier = new SchemaCopier([{ region: "a", client: leader.client }], local.client, log, 60_000);

    await copier.runOnce();
    expect(local.subjects.get("telemetry.raw-value")?.[0]?.id).toBe(1);
    expect(copier.stats).toMatchObject({ runs: 1, copied: 1, failures: 0 });

    leader.state.down = true;
    await copier.runOnce();
    expect(copier.stats.failures).toBe(1);
    expect(local.subjects.get("telemetry.raw-value")).toHaveLength(1);

    leader.state.down = false;
    await leader.client.register("alerts-value", { schema: "a", schemaType: "PROTOBUF" });
    await copier.runOnce();
    expect(local.subjects.get("alerts-value")?.[0]?.id).toBe(2);
    expect(copier.stats.copied).toBe(2);
  });

  it("reports a version this region holds differently once, and leaves it alone", async () => {
    const leader = fakeRegistry("http://leader");
    const local = fakeRegistry("http://local");
    await leader.client.register("unrelated-value", { schema: "u" });
    await leader.client.register("s-value", { schema: "leader" }); // id 2
    await local.client.register("s-value", { schema: "local" }); // id 1 here
    const log = quiet();
    const copier = new SchemaCopier([{ region: "a", client: leader.client }], local.client, log, 60_000);
    await copier.runOnce();
    await copier.runOnce();
    expect(copier.stats.conflicts).toBe(1);
    expect(log.lines.filter((l) => l.level === "warn")).toHaveLength(1);
    expect(local.subjects.get("s-value")!.map((v) => v.schema)).toEqual(["local"]);
  });
});
