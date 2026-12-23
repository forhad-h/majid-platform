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

/** Applies every statement of every file, in order. Statements are idempotent. */
export async function migrateClickHouse(ch: ClickHouse, dir = CLICKHOUSE_MIGRATIONS_DIR): Promise<string[]> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  for (const f of files) for (const stmt of splitStatements(await readFile(join(dir, f), "utf8"))) await ch.command(stmt);
  return files;
}
