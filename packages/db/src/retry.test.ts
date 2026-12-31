import { describe, expect, it } from "vitest";
import { retryTransient } from "./retry.ts";

describe("retryTransient options", () => {
  it("waits out what isTransient says, and gives up on the rest", async () => {
    let calls = 0;
    const result = await retryTransient(
      async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error("replica gone"), { status: 503 });
        return "stored";
      },
      { heartbeat: async () => {}, stillWanted: () => true, sleep: async () => {}, isTransient: (e) => (e as { status: number }).status >= 500 },
    );
    expect([result, calls]).toEqual(["stored", 2]);

    const bad = Object.assign(new Error("syntax"), { status: 400 });
    await expect(
      retryTransient(async () => Promise.reject(bad), {
        heartbeat: async () => {},
        stillWanted: () => true,
        sleep: async () => {},
        isTransient: (e) => (e as { status: number }).status >= 500,
      }),
    ).rejects.toBe(bad);
  });

  it("heartbeats while one attempt hangs", async () => {
    let beats = 0;
    const result = await retryTransient(() => new Promise<string>((r) => setTimeout(() => r("stored"), 120)), {
      heartbeat: async () => void (beats += 1),
      stillWanted: () => true,
      heartbeatEveryMs: 25,
    });
    expect(result).toBe("stored");
    expect(beats).toBeGreaterThanOrEqual(3);
  });
});
