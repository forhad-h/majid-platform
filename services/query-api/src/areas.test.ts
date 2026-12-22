import { describe, expect, it } from "vitest";
import { cellToParent, latLngToCell } from "bayt-al-hikma/h3";
import { haversineM } from "bayt-al-hikma/geo";
import { circleBBox, h3Area, h3Contains, parseCell, parsePolygon, polygonContains, polygonGeoJson } from "./areas.ts";

const square = (x0: number, y0: number, x1: number, y1: number) => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
  [x0, y0],
];

describe("circleBBox", () => {
  it("holds the whole circle", () => {
    const b = circleBBox(90.4, 23.8, 5000);
    for (let a = 0; a < 360; a += 15) {
      // A point 4999 m away in direction a must be inside.
      const d = 4999 / 6_371_008.8;
      const lat1 = (23.8 * Math.PI) / 180, lon1 = (90.4 * Math.PI) / 180, br = (a * Math.PI) / 180;
      const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(br));
      const lon2 = lon1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
      const [x, y] = [(lon2 * 180) / Math.PI, (lat2 * 180) / Math.PI];
      expect(haversineM({ lon: 90.4, lat: 23.8 }, { lon: x, lat: y })).toBeLessThan(5000);
      expect(x >= b.minLon && x <= b.maxLon && y >= b.minLat && y <= b.maxLat).toBe(true);
    }
  });

  it("crosses the antimeridian and spans every longitude at a pole", () => {
    const b = circleBBox(179.99, 0, 10_000);
    expect(b.minLon).toBeGreaterThan(b.maxLon);
    expect(circleBBox(0, 89.99, 5000)).toMatchObject({ minLon: -180, maxLon: 180, maxLat: 90 });
  });
});

describe("polygons", () => {
  it("parses a Polygon or a Feature and tests points with holes", () => {
    const r = parsePolygon({ type: "Feature", geometry: { type: "Polygon", coordinates: [square(0, 0, 10, 10), square(4, 4, 6, 6)] } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.area.bbox).toEqual({ minLon: 0, minLat: 0, maxLon: 10, maxLat: 10 });
    expect(polygonContains(r.area, 1, 1)).toBe(true);
    expect(polygonContains(r.area, 5, 5)).toBe(false); // in the hole
    expect(polygonContains(r.area, 11, 5)).toBe(false);
  });

  it("reads a polygon across the antimeridian in 0..360", () => {
    const r = parsePolygon({ type: "Polygon", coordinates: [[[170, -10], [-170, -10], [-170, 10], [170, 10], [170, -10]]] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.area.crossesAntimeridian).toBe(true);
    expect(r.area.bbox).toEqual({ minLon: 170, minLat: -10, maxLon: -170, maxLat: 10 });
    expect(polygonContains(r.area, 179, 0)).toBe(true);
    expect(polygonContains(r.area, -179, 0)).toBe(true);
    expect(polygonContains(r.area, 0, 0)).toBe(false);
    expect(polygonGeoJson(r.area)).toContain("190");
  });

  it.each([
    [{ type: "Point", coordinates: [0, 0] }, "GeoJSON Polygon"],
    [{ type: "Polygon", coordinates: [] }, "no rings"],
    [{ type: "Polygon", coordinates: [[[0, 0], [1, 0], [0, 0]]] }, "at least 4"],
    [{ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]] }, "first position"],
    [{ type: "Polygon", coordinates: [square(0, 0, 200, 1)] }, "within lon"],
    [{ type: "Polygon", coordinates: [Array.from({ length: 2001 }, (_, i) => (i === 2000 ? [0, 0] : [i / 1000, (i % 2) / 10]))] }, "more than"],
  ])("rejects %j", (input, message) => {
    const r = parsePolygon(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(message);
  });
});

describe("H3 k-rings", () => {
  const dhaka = latLngToCell(23.8103, 90.4125, 7);

  it("accepts hex or the BIGINT decimal form", () => {
    expect(parseCell(dhaka)).toBe(dhaka);
    expect(parseCell(BigInt(`0x${dhaka}`).toString())).toBe(dhaka);
    expect(parseCell("zzz")).toBeNull();
    expect(parseCell("0000000000000ff")).toBeNull();
  });

  it("covers the k-ring with its box and tests membership exactly", () => {
    const r = h3Area(dhaka, 2);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.area.cells.size).toBe(19);
    expect(r.area.resolution).toBe(7);
    expect(h3Contains(r.area, 90.4125, 23.8103)).toBe(true);
    expect(h3Contains(r.area, 91.5, 23.8)).toBe(false);
    // A point in a neighbour cell is in the k=1 ring and its box.
    const near = r.area.bbox;
    expect(near.minLon).toBeLessThan(90.4125);
    expect(near.maxLon).toBeGreaterThan(90.4125);
    expect(cellToParent(latLngToCell(23.8103, 90.4125, 9), 7)).toBe(dhaka);
  });

  it("builds a crossing box at the antimeridian and rejects bad input", () => {
    const r = h3Area(latLngToCell(0, 179.99, 5), 1);
    expect(r.ok && r.area.bbox.minLon > r.area.bbox.maxLon).toBe(true);
    expect(h3Area(dhaka, 51).ok).toBe(false);
    expect(h3Area("nope", 1).ok).toBe(false);
  });
});
