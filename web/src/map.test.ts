import { describe, expect, it, vi } from "vitest";
import { ApiError, fetchLatest, latestUrl, type AssetPosition } from "./api.ts";
import { assetLabel, formatAge, formatAltitude, formatCoord, formatHeading, formatSpeed } from "./format.ts";
import { assetColor, iconKind } from "./icons.ts";
import { graticule, offlineStyle, resolveMapStyle } from "./mapStyle.ts";
import { ageSeconds, clockSkewMs, drawPosition, MAX_EXTRAPOLATION_SECONDS } from "./motion.ts";
import { viewBoxFromBounds, viewBoxKey, wrapLon } from "./viewport.ts";

const plane: AssetPosition = {
  asset_key: "opensky:5ab001",
  asset_id: "a1",
  source: "opensky",
  external_id: "5ab001",
  asset_type: "aircraft",
  callsign: "SIM001",
  ts: "2026-12-18T16:00:00.000Z",
  lat: 47,
  lon: 8,
  speed_mps: 200,
  heading_deg: 90,
  altitude_m: 9000,
  h3_cell: null,
};
const T0 = Date.parse(plane.ts);

describe("latestUrl", () => {
  it("builds the query in the API's order", () => {
    expect(latestUrl("/api/", { bbox: { minLon: 5.75, minLat: 45.5, maxLon: 10.75, maxLat: 48 }, maxAgeSeconds: 900 })).toBe(
      "/api/v1/assets/latest?bbox=5.75%2C45.5%2C10.75%2C48&max_age=900",
    );
    expect(latestUrl("http://q:8090", { bbox: null })).toBe("http://q:8090/v1/assets/latest");
  });
});

describe("fetchLatest", () => {
  it("returns the body on success", async () => {
    const body = { server_time: plane.ts, count: 1, truncated: false, assets: [plane] };
    const f = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
    expect(await fetchLatest("/api", { bbox: null }, undefined, f)).toEqual(body);
  });

  it("raises the API's detail on error", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ detail: "bbox: bad" }), { status: 400 }));
    await expect(fetchLatest("/api", { bbox: null }, undefined, f)).rejects.toEqual(new ApiError(400, "bbox: bad"));
  });

  it("falls back to the status when the error isn't JSON", async () => {
    const f = vi.fn(async () => new Response("Bad Gateway", { status: 502 }));
    await expect(fetchLatest("/api", { bbox: null }, undefined, f)).rejects.toThrow("HTTP 502");
  });
});

describe("viewBoxFromBounds", () => {
  it("pads and snaps outward to a quarter-degree grid", () => {
    expect(viewBoxFromBounds({ west: 6, south: 46, east: 10, north: 48 })).toEqual({
      minLon: 5.25,
      minLat: 45.5,
      maxLon: 10.75,
      maxLat: 48.5,
    });
  });

  it("keeps the same box for a small pan", () => {
    const a = viewBoxFromBounds({ west: 6, south: 46, east: 10, north: 48 });
    const b = viewBoxFromBounds({ west: 6.01, south: 46.01, east: 10.01, north: 48.01 });
    expect(viewBoxKey(a)).toBe(viewBoxKey(b));
  });

  it("returns a box that crosses the antimeridian when the view does", () => {
    const v = viewBoxFromBounds({ west: 170, south: -10, east: 190, north: 10 }, 0)!;
    expect(v.minLon).toBe(170);
    expect(v.maxLon).toBe(-170);
  });

  it("asks for the whole world when the view wraps around it", () => {
    expect(viewBoxFromBounds({ west: -300, south: -80, east: 300, north: 80 })).toBeNull();
    expect(viewBoxKey(null)).toBe("world");
  });

  it("clamps latitude", () => {
    const v = viewBoxFromBounds({ west: 0, south: -85, east: 10, north: 85 })!;
    expect(v.minLat).toBe(-90);
    expect(v.maxLat).toBe(90);
  });

  it("wraps longitudes", () => {
    expect(wrapLon(190)).toBe(-170);
    expect(wrapLon(-190)).toBe(170);
    expect(wrapLon(180)).toBe(180);
    expect(wrapLon(-180)).toBe(-180);
  });
});

describe("drawPosition", () => {
  it("projects along the heading for the time since the fix", () => {
    const [lon, lat] = drawPosition(plane, T0 + 10_000);
    expect(lat).toBeCloseTo(47, 6);
    // 2 km east at 47° N.
    expect((lon - 8) * 111_320 * Math.cos((47 * Math.PI) / 180)).toBeCloseTo(2000, 0);
  });

  it("stops projecting after the cap", () => {
    const capped = drawPosition(plane, T0 + MAX_EXTRAPOLATION_SECONDS * 1000);
    expect(drawPosition(plane, T0 + 600_000)).toEqual(capped);
  });

  it("corrects for browser clock skew", () => {
    // Browser clock 10 s behind the server: still 10 s of motion.
    expect(drawPosition(plane, T0, 10_000)).toEqual(drawPosition(plane, T0 + 10_000));
  });

  it("leaves assets without speed or heading, or with a fix in the future, where they are", () => {
    expect(drawPosition({ ...plane, heading_deg: null }, T0 + 10_000)).toEqual([8, 47]);
    expect(drawPosition({ ...plane, speed_mps: 0 }, T0 + 10_000)).toEqual([8, 47]);
    expect(drawPosition(plane, T0 - 5_000)).toEqual([8, 47]);
  });

  it("wraps across the antimeridian", () => {
    const [lon] = drawPosition({ ...plane, lon: 179.99, lat: 0 }, T0 + 10_000);
    expect(lon).toBeLessThan(-179.9);
  });
});

describe("clock helpers", () => {
  it("computes age and skew", () => {
    expect(ageSeconds(plane.ts, T0 + 4_400)).toBe(4);
    expect(ageSeconds(plane.ts, T0 - 1_000)).toBe(0);
    expect(clockSkewMs("2026-12-18T16:00:05.000Z", T0)).toBe(5000);
    expect(clockSkewMs("garbage", T0)).toBe(0);
  });
});

describe("format", () => {
  it("formats units the way pilots read them", () => {
    expect(formatSpeed(100)).toBe("194 kt");
    expect(formatAltitude(10_000)).toBe("32,808 ft");
    expect(formatHeading(5)).toBe("005°");
    expect(formatHeading(359.6)).toBe("000°");
    expect(formatSpeed(null)).toBe("–");
    expect(formatAge(42)).toBe("42 s ago");
    expect(formatAge(125)).toBe("2 min ago");
    expect(formatAge(7300)).toBe("2 h ago");
    expect(formatCoord(-33.5, -70.25)).toBe("33.5000° S, 70.2500° W");
    expect(assetLabel({ callsign: "  ", external_id: "abc" })).toBe("abc");
    expect(assetLabel({ callsign: "SWR12", external_id: "abc" })).toBe("SWR12");
  });
});

describe("icons", () => {
  it("picks an icon by type and heading", () => {
    expect(iconKind(plane)).toBe("aircraft");
    expect(iconKind({ asset_type: "vehicle", heading_deg: 10 })).toBe("arrow");
    expect(iconKind({ asset_type: "aircraft", heading_deg: null })).toBe("dot");
  });

  it("fades stale assets and highlights the selected one", () => {
    expect(assetColor("aircraft", 5)[3]).toBe(255);
    expect(assetColor("aircraft", 61)[3]).toBe(110);
    expect(assetColor("unknown", 0)).toEqual([90, 98, 110, 255]);
    expect(assetColor("aircraft", 0, true)).toEqual([220, 20, 60, 255]);
  });
});

describe("map style", () => {
  it("uses the configured style when it loads", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ version: 8, sources: {}, layers: [] })));
    expect(await resolveMapStyle("https://tiles.example/style.json", f)).toEqual({
      style: "https://tiles.example/style.json",
      offline: false,
    });
  });

  it("falls back to the offline grid when it doesn't", async () => {
    const blocked = vi.fn(async () => new Response("Forbidden", { status: 403 }));
    const down = vi.fn(async () => Promise.reject(new TypeError("fetch failed")));
    const notStyle = vi.fn(async () => new Response(JSON.stringify({ hello: 1 })));
    for (const f of [blocked, down, notStyle]) {
      const r = await resolveMapStyle("https://tiles.example/style.json", f);
      expect(r.offline).toBe(true);
      expect(r.style).toEqual(offlineStyle());
    }
  });

  it("draws a closed grid", () => {
    const g = graticule(30);
    expect(g.features.filter((f) => f.geometry.coordinates[0]![1] === -85)).toHaveLength(13);
  });
});
