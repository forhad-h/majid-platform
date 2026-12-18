import { createPool, migrate } from "../index.ts";

const pool = createPool();
try {
  const applied = await migrate(pool);
  console.log(applied.length ? `applied: ${applied.join(", ")}` : "database is up to date");
} finally {
  await pool.end();
}
