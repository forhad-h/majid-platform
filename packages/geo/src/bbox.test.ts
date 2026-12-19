import { describe, expect, it } from "vitest";
import { bboxContains, enclosingCircle, haversineM, parseBBox, splitAntimeridian } from "./bbox.ts";

describe("parseBBox", () => {
  it("parses minLon,minLat,maxLon,maxLat", () => {
    expect(parseBBox("5.9, 45.8,10.5,47.8")).toEqual({ ok: true, bbox: { minLon: 5.9, minLat: 45.8, maxLon: 10.5, maxLat: 47.8 } });
  });

  it.each(["1,2,3", "a,b,c,d", "1,2,3,4,5", "-181,0,0,1", "0,-91,1,1", "0,10,1,5", "1e2,0,1,1", ""])(
    "rejects %j",
    (raw) => expect(parseBBox(raw).ok).toBe(false),
  );

  it("accepts a box that crosses the antimeridian and splits it", () => {
    const r = parseBBox("170,-10,-170,10");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(splitAntimeridian(r.bbox)).toEqual([
      { minLon: 170, minLat: -10, maxLon: 180, maxLat: 10 },
      { minLon: -180, minLat: -10, maxLon: -170, maxLat: 10 },
    ]);
  });
});

describe("bboxContains", () => {
  const swiss = { minLon: 5.9, minLat: 45.8, maxLon: 10.5, maxLat: 47.8 };
  it("includes points inside and on the edge", () => {
    expect(bboxContains(swiss, 8, 47)).toBe(true);
    expect(bboxContains(swiss, 5.9, 45.8)).toBe(true);
    expect(bboxContains(swiss, 11, 47)).toBe(false);
    expect(bboxContains(swiss, 8, 48)).toBe(false);
  });

  it("wraps across the antimeridian", () => {
    const pacific = { minLon: 170, minLat: -30, maxLon: -170, maxLat: 0 };
    expect(bboxContains(pacific, 179.5, -17)).toBe(true);
    expect(bboxContains(pacific, -179.5, -14)).toBe(true);
    expect(bboxContains(pacific, 0, -14)).toBe(false);
  });
});

describe("enclosingCircle", () => {
  it("measures distance on the sphere", () => {
    // Zurich to Geneva is about 224 km.
    expect(haversineM(8.54, 47.37, 6.14, 46.2) / 1000).toBeCloseTo(224, -1);
  });

  it.each([
    { minLon: 5.9, minLat: 45.8, maxLon: 10.5, maxLat: 47.8 },
    { minLon: -10, minLat: 60, maxLon: 50, maxLat: 80 },
    { minLon: 100, minLat: -40, maxLon: 160, maxLat: 10 },
  ])("holds every point of %j", (b) => {
    const c = enclosingCircle(b);
    for (let i = 0; i <= 20; i++) {
      for (let j = 0; j <= 20; j++) {
        const lon = b.minLon + ((b.maxLon - b.minLon) * i) / 20;
        const lat = b.minLat + ((b.maxLat - b.minLat) * j) / 20;
        expect(haversineM(c.lon, c.lat, lon, lat)).toBeLessThanOrEqual(c.radiusM);
      }
    }
  });

  it("refuses a box that still crosses 180°", () => {
    expect(() => enclosingCircle({ minLon: 170, minLat: 0, maxLon: -170, maxLat: 1 })).toThrow(RangeError);
  });
});
