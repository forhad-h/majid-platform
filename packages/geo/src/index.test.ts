import { describe, expect, it } from "vitest";
import { cellToLatLng, getResolution, isValidCell, latLngToCell } from "h3-js";
import { h3BigIntToHex, h3CellBigInt } from "./index.ts";

describe("h3CellBigInt", () => {
  it("encodes the same cell h3-js computes, and fits in a signed BIGINT", () => {
    const cell = h3CellBigInt(47.4502, 8.5618, 8);
    const hex = h3BigIntToHex(cell);
    expect(hex).toBe(latLngToCell(47.4502, 8.5618, 8));
    expect(isValidCell(hex)).toBe(true);
    expect(getResolution(hex)).toBe(8);
    expect(cell).toBeLessThan(2n ** 63n);
    expect(cell).toBeGreaterThan(0n);
  });

  it("keeps the point inside its cell neighbourhood", () => {
    const [lat, lon] = cellToLatLng(h3BigIntToHex(h3CellBigInt(-33.86, 151.21, 9)));
    expect(Math.abs(lat - -33.86)).toBeLessThan(0.01);
    expect(Math.abs(lon - 151.21)).toBeLessThan(0.01);
  });

  it("rejects invalid resolutions", () => {
    expect(() => h3CellBigInt(0, 0, 16)).toThrow(RangeError);
    expect(() => h3CellBigInt(0, 0, 1.5)).toThrow(RangeError);
  });
});
