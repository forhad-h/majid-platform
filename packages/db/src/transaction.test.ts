import { describe, expect, it } from "vitest";
import type pg from "pg";
import { withTransaction } from "./outbox.ts";

/** A pool with one client that logs each statement. */
function fakePool() {
  const log: string[] = [];
  const client = { query: async (sql: string) => void log.push(sql), release: () => void log.push("release") };
  return { pool: { connect: async () => client } as unknown as pg.Pool, log };
}
const pgError = (code: string) => Object.assign(new Error(code), { code });

describe("withTransaction", () => {
  it("runs a transaction Postgres ended to break a deadlock again, and returns its result", async () => {
    const { pool, log } = fakePool();
    let calls = 0;
    const out = await withTransaction(pool, async () => {
      calls += 1;
      if (calls < 3) throw pgError(calls === 1 ? "40P01" : "40001");
      return "done";
    });
    expect([out, calls]).toEqual(["done", 3]);
    expect(log).toEqual(["BEGIN", "ROLLBACK", "release", "BEGIN", "ROLLBACK", "release", "BEGIN", "COMMIT", "release"]);
  });

  it("gives up after its attempts, and at once on any other error", async () => {
    const { pool } = fakePool();
    let calls = 0;
    await expect(
      withTransaction(pool, async () => {
        calls += 1;
        throw pgError("40P01");
      }),
    ).rejects.toThrow("40P01");
    expect(calls).toBe(4);
    calls = 0;
    await expect(
      withTransaction(pool, async () => {
        calls += 1;
        throw pgError("23505");
      }),
    ).rejects.toThrow("23505");
    expect(calls).toBe(1);
  });
});
