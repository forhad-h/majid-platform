import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLICKHOUSE_MIGRATIONS_DIR, replicatedEngines, splitStatements } from "./migrate.ts";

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
