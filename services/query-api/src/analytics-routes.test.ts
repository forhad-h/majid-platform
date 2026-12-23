import { describe, expect, it, vi } from "vitest";
import { buildQueryApi } from "./app.ts";

const positions = { latest: async () => [], near: async () => [], ping: async () => {} };

describe("analytics routes", () => {
  it("answers the daily and hourly dashboards from the store", async () => {
    const daily = vi.fn(async () => ({ rows: [{ day: "2026-12-22", source: "opensky", asset_type: "aircraft", fixes: 10, assets: 2, avg_speed_mps: 200, max_speed_mps: 250 }], elapsedMs: 12.4, rowsRead: 5 }));
    const hourly = vi.fn(async () => ({ rows: [], elapsedMs: 3, rowsRead: 0 }));
    const app = buildQueryApi({ store: positions, analytics: { daily, hourly } });
    const r = await app.inject({ url: "/v1/analytics/daily" });
    expect(r.json()).toMatchObject({ days: 30, query_ms: 12, rows: [{ fixes: 10 }] });
    expect(daily).toHaveBeenCalledWith(30, undefined);
    expect((await app.inject({ url: "/v1/analytics/hourly?source=fleet-mqtt&days=3" })).json()).toMatchObject({ days: 3, source: "fleet-mqtt" });
    expect(hourly).toHaveBeenCalledWith(3, "fleet-mqtt");
  });

  it("checks its parameters and reports a down store", async () => {
    const down = vi.fn(async () => {
      throw new Error("connection refused");
    });
    const app = buildQueryApi({ store: positions, analytics: { daily: down, hourly: down } });
    expect((await app.inject({ url: "/v1/analytics/daily?days=0" })).statusCode).toBe(400);
    expect((await app.inject({ url: "/v1/analytics/hourly" })).statusCode).toBe(400);
    expect((await app.inject({ url: "/v1/analytics/daily" })).statusCode).toBe(503);
    expect((await buildQueryApi({ store: positions }).inject({ url: "/v1/analytics/daily" })).statusCode).toBe(503);
  });
});
