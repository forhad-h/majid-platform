import { createPool } from "@majid/db";
import { buildQueryApi } from "./app.ts";
import { PgLatestPositionStore } from "./store.ts";

const port = Number(process.env.QUERY_API_PORT ?? 8090);
const corsOrigins = (process.env.QUERY_API_CORS_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const pool = createPool();
const app = buildQueryApi({
  store: new PgLatestPositionStore(pool),
  corsOrigins,
  logger: { level: process.env.LOG_LEVEL ?? "info" },
});
await app.listen({ host: "0.0.0.0", port });

async function shutdown() {
  await app.close();
  await pool.end();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
