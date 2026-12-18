import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";

/** Repo-root `db/migrations`. */
export const DEFAULT_MIGRATIONS_DIR = resolve(fileURLToPath(new URL("../../../db/migrations", import.meta.url)));

export interface Migration {
  version: string;
  file: string;
}

/** Migrations are `NNNN_name.sql`, applied in lexical order, each in its own transaction. */
export async function listMigrations(dir = DEFAULT_MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  return files.map((file) => ({ version: file.replace(/\.sql$/, ""), file: join(dir, file) }));
}

/**
 * Apply pending migrations. An advisory lock keeps two runners (say, two service
 * replicas starting at once) from applying the same migration concurrently.
 */
export async function migrate(pool: pg.Pool, dir = DEFAULT_MIGRATIONS_DIR): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('majid_schema_migrations'))");
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    const done = new Set(
      (await client.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
    );
    for (const m of await listMigrations(dir)) {
      if (done.has(m.version)) continue;
      const sql = await readFile(m.file, "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [m.version]);
        await client.query("COMMIT");
        applied.push(m.version);
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${m.version} failed: ${(e as Error).message}`, { cause: e });
      }
    }
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('majid_schema_migrations'))").catch(() => {});
    client.release();
  }
}
