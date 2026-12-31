import { describe, expect, it } from "vitest";
import type { TelemetryEvent } from "@majid/contracts";
import type { KafkaMessage } from "@majid/kafka";
import { isTransientDbError, retryTransient, writeIsolatingPoison, type Writer } from "./poison.ts";

const ev = (id: string, altitude_m = 100): TelemetryEvent => ({
  schema_version: 1,
  event_id: id,
  source: "fleet-http",
  external_id: "van-1",
  asset_type: "vehicle",
  ts: "2026-12-23T10:00:00Z",
  lat: 47,
  lon: 8,
  altitude_m,
});
const msg = (offset: string) => ({ key: null, value: Buffer.from("x"), offset }) as unknown as KafkaMessage;
const pgError = (code: string, message: string) => Object.assign(new Error(message), { code });

/** Rejects any batch holding an altitude too large for a REAL column, like Postgres does. */
function fakeWriter(fail: (events: TelemetryEvent[]) => Error | null): Writer & { calls: number } {
  const w = {
    calls: 0,
    async write(events: TelemetryEvent[]) {
      w.calls += 1;
      const err = fail(events);
      if (err) throw err;
      return { received: events.length, inserted: events.length, duplicates: 0, assetsUpserted: 0 };
    },
  };
  return w;
}

describe("writeIsolatingPoison", () => {
  it("writes a clean batch in one call", async () => {
    const w = fakeWriter(() => null);
    const out = await writeIsolatingPoison(w, [ev("a"), ev("b")], [msg("1"), msg("2")]);
    expect(out.result.inserted).toBe(2);
    expect(out.poison).toEqual([]);
    expect(w.calls).toBe(1);
  });

  it("dead-letters only the rows the database rejects, and writes the rest", async () => {
    const w = fakeWriter((events) =>
      events.some((e) => (e.altitude_m ?? 0) > 3.4e38) ? pgError("22003", "value out of range: overflow") : null,
    );
    const out = await writeIsolatingPoison(w, [ev("a"), ev("bad", 1e300), ev("c")], [msg("1"), msg("2"), msg("3")]);
    expect(out.result.inserted).toBe(2);
    expect(out.poison).toHaveLength(1);
    expect(out.poison[0]!.message.offset).toBe("2");
    expect(out.poison[0]!.error).toBe("db: value out of range: overflow");
  });

  it("lets connection errors fail the batch so it is retried", async () => {
    const w = fakeWriter(() => pgError("57P01", "terminating connection due to administrator command"));
    await expect(writeIsolatingPoison(w, [ev("a")], [msg("1")])).rejects.toThrow("terminating");
    const net = fakeWriter(() => new Error("Connection terminated unexpectedly"));
    await expect(writeIsolatingPoison(net, [ev("a")], [msg("1")])).rejects.toThrow("Connection terminated");
  });

  it("sorts errors into transient and not", () => {
    expect(isTransientDbError(pgError("08006", "x"))).toBe(true);
    expect(isTransientDbError(pgError("40P01", "deadlock"))).toBe(true);
    expect(isTransientDbError(pgError("ECONNREFUSED", "x"))).toBe(true);
    expect(isTransientDbError(pgError("22003", "overflow"))).toBe(false);
    expect(isTransientDbError(pgError("23503", "fk"))).toBe(false);
  });
});

describe("retryTransient", () => {
  const noSleep = async () => {};
  it("waits out a database outage, heartbeating, then returns the write", async () => {
    let calls = 0;
    let beats = 0;
    const waits: number[] = [];
    const result = await retryTransient(
      async () => {
        calls += 1;
        if (calls < 4) throw Object.assign(new Error("Connection terminated unexpectedly"), {});
        return "stored";
      },
      { heartbeat: async () => void (beats += 1), stillWanted: () => true, sleep: noSleep, onRetry: (_e, _a, ms) => waits.push(ms) },
    );
    expect(result).toBe("stored");
    expect(calls).toBe(4);
    expect(beats).toBe(3);
    expect(waits).toEqual([250, 500, 1000]);
  });

  it("gives up at once on an error a retry won't fix, and when the batch is no longer wanted", async () => {
    const bad = Object.assign(new Error("invalid input"), { code: "22P02" });
    await expect(retryTransient(async () => Promise.reject(bad), { heartbeat: async () => {}, stillWanted: () => true, sleep: noSleep })).rejects.toBe(bad);
    let wanted = true;
    const down = new Error("Connection terminated unexpectedly");
    await expect(
      retryTransient(
        async () => {
          wanted = false;
          throw down;
        },
        { heartbeat: async () => {}, stillWanted: () => wanted, sleep: noSleep },
      ),
    ).rejects.toBe(down);
  });
});
