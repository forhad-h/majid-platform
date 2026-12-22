import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";
import { Fleet, fixMessage } from "./fleet.ts";

const center = { lat: 47.3769, lon: 8.5417 };
const now = new Date("2026-12-22T12:00:00.000Z");

describe("simulated fleet", () => {
  it("names vehicles and repeats for the same seed", () => {
    const a = new Fleet({ size: 12, center, seed: 7 });
    const b = new Fleet({ size: 12, center, seed: 7 });
    expect(a.fixes(now).map((f) => f.id)).toEqual(["van-0001", "van-0002", "van-0003", "van-0004", "van-0005", "van-0006", "van-0007", "van-0008", "van-0009", "van-0010", "van-0011", "van-0012"]);
    for (let k = 0; k < 50; k++) {
      a.step(1);
      b.step(1);
    }
    expect(a.fixes(now)).toEqual(b.fixes(now));
    expect(new Fleet({ size: 12, center, seed: 8 }).fixes(now)).not.toEqual(new Fleet({ size: 12, center, seed: 7 }).fixes(now));
  });

  it("keeps every vehicle inside the town at road speeds", () => {
    // 10 blocks of 100 m: a square about 1 km across, rotated, so within 0.75 km of the centre.
    const fleet = new Fleet({ size: 200, center, blocks: 10, blockM: 100, seed: 3 });
    const mPerDegLon = 111_320 * Math.cos((center.lat * Math.PI) / 180);
    for (let t = 0; t < 600; t++) {
      fleet.step(1);
      for (const f of fleet.fixes(now)) {
        const dx = (f.lon - center.lon) * mPerDegLon;
        const dy = (f.lat - center.lat) * 111_320;
        expect(Math.hypot(dx, dy)).toBeLessThan(710);
        expect(f.speed_mps).toBeGreaterThanOrEqual(1);
        expect(f.speed_mps).toBeLessThan(17);
        expect(f.heading_deg).toBeGreaterThanOrEqual(0);
        expect(f.heading_deg).toBeLessThan(360);
      }
    }
  });

  it("moves each vehicle about its speed times the step, along its heading", () => {
    const fleet = new Fleet({ size: 50, center, blocks: 400, blockM: 5000, seed: 11 });
    const before = fleet.fixes(now);
    fleet.step(2);
    const after = fleet.fixes(now);
    const mPerDegLon = 111_320 * Math.cos((center.lat * Math.PI) / 180);
    let checked = 0;
    after.forEach((f, k) => {
      const b = before[k]!;
      if (f.heading_deg !== b.heading_deg) return; // turned at a junction
      const dx = (f.lon - b.lon) * mPerDegLon;
      const dy = (f.lat - b.lat) * 111_320;
      const dist = Math.hypot(dx, dy);
      expect(dist).toBeGreaterThan(2 * Math.min(b.speed_mps, f.speed_mps) - 1);
      expect(dist).toBeLessThan(2 * Math.max(b.speed_mps, f.speed_mps) + 1);
      const bearing = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
      const diff = Math.abs(((bearing - f.heading_deg + 540) % 360) - 180);
      expect(diff).toBeLessThan(1);
      checked += 1;
    });
    expect(checked).toBeGreaterThan(40);
  });

  it("publishes each fix on its own vehicle topic", () => {
    const [f] = new Fleet({ size: 1, center }).fixes(now);
    const m = fixMessage(f!);
    expect(m.topic).toBe("fleet/van-0001/telemetry");
    expect(JSON.parse(m.payload)).toEqual({ ts: now.toISOString(), lat: f!.lat, lon: f!.lon, speed_mps: f!.speed_mps, heading_deg: f!.heading_deg, battery_pct: f!.battery_pct });
  });

  it("reads its settings, rejecting bad ones", () => {
    expect(loadConfig({})).toMatchObject({ size: 1000, center, intervalMs: 1000, qos: 1 });
    expect(loadConfig({ FLEET_SIZE: "20", FLEET_CENTER: "23.81,90.41", FLEET_QOS: "0" })).toMatchObject({ size: 20, center: { lat: 23.81, lon: 90.41 }, qos: 0 });
    expect(() => loadConfig({ FLEET_SIZE: "0" })).toThrow();
    expect(() => loadConfig({ FLEET_CENTER: "nowhere" })).toThrow();
    expect(() => loadConfig({ FLEET_QOS: "2" })).toThrow();
  });
});
