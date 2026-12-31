import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClickHouse } from "./client.ts";

export const CLICKHOUSE_MIGRATIONS_DIR = resolve(fileURLToPath(new URL("../../../db/clickhouse", import.meta.url)));

/** Splits a file into statements on `;` at the end of a line (comments dropped). */
export function splitStatements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n")
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * For replicated ClickHouse (two replicas sharing a Replicated database, as in
 * production): every MergeTree family engine becomes its Replicated variant, with
 * the database's default path and replica name, so rows reach both replicas. The
 * migration files stay written for one server (the dev stack).
 */
export function replicatedEngines(stmt: string): string {
  return stmt.replace(/\bENGINE\s*=\s*(?!Replicated)((?:Replacing|Aggregating|Summing|Collapsing|VersionedCollapsing)?MergeTree)\b/g, "ENGINE = Replicated$1");
}

export interface MigrateOptions {
  /** Use replicated engines (`CLICKHOUSE_REPLICATED=1`). */
  replicated?: boolean;
}

/**
 * Applies every statement of every file, in order. Statements are idempotent.
 * Replicated, each statement waits only for the replica it runs on, not the others
 * (`distributed_ddl_task_timeout=0`): a replica that is down applies it from the
 * database's DDL log when it is back, and a service starting meanwhile isn't held
 * up by it.
 */
export async function migrateClickHouse(
  ch: ClickHouse,
  dir = CLICKHOUSE_MIGRATIONS_DIR,
  opts: MigrateOptions = { replicated: process.env.CLICKHOUSE_REPLICATED === "1" },
): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  for (const f of files) {
    for (const stmt of splitStatements(await readFile(join(dir, f), "utf8"))) await (opts.replicated ? ch.command(replicatedEngines(stmt), {}, { distributed_ddl_task_timeout: 0 }) : ch.command(stmt));
  }
  return files;
}
