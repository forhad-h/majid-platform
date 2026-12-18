import { describe, expect, it } from "vitest";
import { listMigrations } from "./migrate.ts";

describe("listMigrations", () => {
  it("finds the repo migrations in order", async () => {
    const ms = await listMigrations();
    expect(ms.length).toBeGreaterThan(0);
    expect(ms[0]!.version).toBe("0001_core_schema");
    const versions = ms.map((m) => m.version);
    expect([...versions].sort()).toEqual(versions);
  });
});
