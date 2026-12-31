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

  it("settles a subject two regions registered apart: one history, every schema keeping its id", async () => {
    const a = fakeRegistry("http://a");
    const b = fakeRegistry("http://b");
    for (const r of [a, b]) await r.client.importVersion("s-value", { schema: "v1", id: 1, version: 1 });
    // Cut off from each other, each registered a version 2 from its own id block.
    await a.client.importVersion("s-value", { schema: "from a", id: 2, version: 2 });
    await b.client.importVersion("s-value", { schema: "from b", id: 1_000_001, version: 2 });
    const log = quiet();
    const intoB = new SchemaCopier([{ region: "a", client: a.client }], b.client, log, 60_000);
    await intoB.runOnce();
    // b now holds a's version 2 and then its own; a only has to copy b's on.
    const intoA = new SchemaCopier([{ region: "b", client: b.client }], a.client, quiet(), 60_000);
    await intoA.runOnce();
    for (const r of [a, b])
      expect(r.history("s-value")).toEqual([
        [1, 1],
        [2, 2],
        [3, 1_000_001],
      ]);
    expect(log.lines.filter((l) => l.level === "warn")).toHaveLength(1);
    expect(intoB.stats).toMatchObject({ settled: 1, conflicts: 0 });
    expect(intoA.stats).toMatchObject({ settled: 0, copied: 1, conflicts: 0 });
    await intoB.runOnce();
    expect(intoB.stats.settled).toBe(1);
  });
});
