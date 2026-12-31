import { describe, expect, it, vi } from "vitest";
import { createPool } from "./index.ts";

describe("createPool", () => {
  it("survives an idle connection dropping (the pool's error event)", async () => {
    const pool = createPool("postgres://u:p@127.0.0.1:1/none", 1);
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      // With no listener, emitting 'error' would throw and end the process.
      expect(() => pool.emit("error", new Error("Connection terminated unexpectedly"))).not.toThrow();
      expect(String(write.mock.calls[0]?.[0])).toContain("idle database connection lost");
    } finally {
      write.mockRestore();
      await pool.end();
    }
  });
});

describe("createPool connection limit", () => {
  it("fails a connection that doesn't come up in time instead of waiting forever", async () => {
    const net = await import("node:net");
    // A server that accepts TCP and never answers, like a node that just vanished behind a load balancer.
    const silent = net.createServer(() => {});
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const port = (silent.address() as { port: number }).port;
    process.env.DATABASE_CONNECT_TIMEOUT_MS = "300";
    const pool = createPool(`postgres://u:p@127.0.0.1:${port}/none`, 1);
    try {
      const t0 = Date.now();
      await expect(pool.query("SELECT 1")).rejects.toThrow(/timeout/i);
      expect(Date.now() - t0).toBeLessThan(3000);
    } finally {
      delete process.env.DATABASE_CONNECT_TIMEOUT_MS;
      await pool.end();
      silent.close();
    }
  });
});
