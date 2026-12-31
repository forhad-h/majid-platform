import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ClickHouseError, isTransientClickHouseError } from "./client.ts";
import { CLICKHOUSE_MIGRATIONS_DIR, migrateClickHouse, replicatedEngines, splitStatements } from "./migrate.ts";

describe("ClickHouse migrations for replicas", () => {
  it("turns every MergeTree family engine into its replicated variant, arguments kept", () => {
    expect(replicatedEngines("CREATE TABLE t (a UInt8) ENGINE = ReplacingMergeTree(received_at) ORDER BY a")).toBe(
      "CREATE TABLE t (a UInt8) ENGINE = ReplicatedReplacingMergeTree(received_at) ORDER BY a",
    );
    expect(replicatedEngines("ENGINE = AggregatingMergeTree\nORDER BY a")).toBe("ENGINE = ReplicatedAggregatingMergeTree\nORDER BY a");
    expect(replicatedEngines("ENGINE=MergeTree ORDER BY a")).toBe("ENGINE = ReplicatedMergeTree ORDER BY a");
    expect(replicatedEngines("ENGINE = ReplicatedMergeTree ORDER BY a")).toBe("ENGINE = ReplicatedMergeTree ORDER BY a");
    expect(replicatedEngines("CREATE MATERIALIZED VIEW v TO t AS SELECT 1")).toBe("CREATE MATERIALIZED VIEW v TO t AS SELECT 1");
  });

  it("leaves no table of the real migrations unreplicated", () => {
    for (const f of readdirSync(CLICKHOUSE_MIGRATIONS_DIR).filter((n) => n.endsWith(".sql"))) {
      for (const stmt of splitStatements(readFileSync(join(CLICKHOUSE_MIGRATIONS_DIR, f), "utf8")).map(replicatedEngines)) {
        if (/ENGINE\s*=/.test(stmt)) expect(stmt, f).toMatch(/ENGINE = Replicated\w*MergeTree/);
      }
    }
  });
});

describe("isTransientClickHouseError", () => {
  it("waits out network failures, timeouts and server errors, not a bad request", () => {
    expect(isTransientClickHouseError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientClickHouseError(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe(true);
    expect(isTransientClickHouseError(new ClickHouseError("Table is in readonly mode", 500))).toBe(true);
    expect(isTransientClickHouseError(new ClickHouseError("Syntax error", 400))).toBe(false);
  });
});

describe("migrateClickHouse", () => {
  it("doesn't wait for other replicas when replicated", async () => {
    const calls: [string, Record<string, string | number> | undefined][] = [];
    const ch = { command: async (sql: string, _p?: object, settings?: Record<string, string | number>) => void calls.push([sql, settings]) };
    await migrateClickHouse(ch as never, undefined, { replicated: true });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(([, s]) => s?.distributed_ddl_task_timeout === 0)).toBe(true);
    calls.length = 0;
    await migrateClickHouse(ch as never, undefined, { replicated: false });
    expect(calls.every(([, s]) => s === undefined)).toBe(true);
  });
});
