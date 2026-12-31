import pg from "pg";
import { watchDatabaseCredentials } from "./credentials.ts";

export { pg };
export { isTransientDbError, retryTransient } from "./retry.ts";
export type { Pool, PoolClient } from "pg";

export function databaseUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.DATABASE_URL ?? "postgres://majid:majid@localhost:5432/majid";
}

/**
 * A connection pool. A connection that drops while idle (the database restarted,
 * or failed over and the load balancer cut its connections) is noted on stderr and
 * dropped from the pool, which opens a new one for the next query; without this
 * listener the pool's 'error' event would end the process. Queries on a lost
 * connection still fail, for the caller to retry, and so does a connection that
 * isn't up within DATABASE_CONNECT_TIMEOUT_MS (10 s).
 */
export function createPool(connectionString = databaseUrlFromEnv(), max = 10): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    application_name: "majid",
    // A new connection must be up within this time, or the attempt fails for the
    // caller to retry: during a failover a connection can land on a node that has
    // just gone, and without a limit it would wait forever.
    connectionTimeoutMillis: Number(process.env.DATABASE_CONNECT_TIMEOUT_MS ?? 10_000),
    // TCP keepalive, so a connection whose server vanished is noticed and dropped.
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
  pool.on("error", (err) => {
    process.stderr.write(`${JSON.stringify({ level: 40, time: Date.now(), msg: "idle database connection lost; the pool will open a new one", err: err.message })}\n`);
  });
  // With Vault-issued database users, restart once the agent writes a new one.
  if (connectionString === process.env.DATABASE_URL) watchDatabaseCredentials();
  return pool;
}

export * from "./migrate.ts";
export * from "./outbox.ts";
export * from "./audit.ts";
export * from "./replication.ts";
export * from "./credentials.ts";
