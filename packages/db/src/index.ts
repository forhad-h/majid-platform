import pg from "pg";

export { pg };
export type { Pool, PoolClient } from "pg";

export function databaseUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.DATABASE_URL ?? "postgres://majid:majid@localhost:5432/majid";
}

export function createPool(connectionString = databaseUrlFromEnv(), max = 10): pg.Pool {
  return new pg.Pool({ connectionString, max, application_name: "majid" });
}

export * from "./migrate.ts";
export * from "./outbox.ts";
export * from "./audit.ts";
export * from "./replication.ts";
