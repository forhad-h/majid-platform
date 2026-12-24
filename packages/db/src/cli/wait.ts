// Waits until the database answers and every migration in db/migrations is applied.
// Kubernetes runs it as an init container, so a service starts only once the
// setup job has migrated the schema (plan 15).
import { createPool } from "../index.ts";
import { listMigrations } from "../migrate.ts";

const timeoutMs = Number(process.env.WAIT_TIMEOUT_MS ?? 600_000);
const deadline = Date.now() + timeoutMs;
const wanted = (await listMigrations()).map((m) => m.version);
const pool = createPool(undefined, 1);
let last = "";
try {
  for (;;) {
    try {
      const r = await pool.query<{ version: string }>("SELECT version FROM schema_migrations");
      const have = new Set(r.rows.map((x) => x.version));
      const missing = wanted.filter((v) => !have.has(v));
      if (missing.length === 0) break;
      last = `waiting for migrations: ${missing.join(", ")}`;
    } catch (e) {
      last = `waiting for the database: ${(e as Error).message}`;
    }
    if (Date.now() > deadline) {
      console.error(last);
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log(`database ready: ${wanted.length} migrations applied`);
} finally {
  await pool.end();
}
