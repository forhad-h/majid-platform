import { describe, expect, it, vi } from "vitest";
import { latLngToCell } from "bayt-al-hikma/h3";
import { buildQueryApi } from "./app.ts";
import { buildAreaSql, buildTrackSql, parseAssetRef, type AreaQuery, type HistoryStore } from "./history.ts";
import type { AssetPosition, LatestPositionStore, LatestQuery, NearQuery } from "./store.ts";

const NOW = new Date("2026-12-19T12:00:00Z");
const pos = (id: string, lon: number, lat: number): AssetPosition => ({
  asset_key: `sim:${id}`,
  asset_id: null,
  source: "sim",
  external_id: id,
  asset_type: "vehicle",
  callsign: null,
  ts: "2026-12-19T11:59:50.000Z",
  lat,
  lon,
  speed_mps: null,
  heading_deg: null,
  altitude_m: null,
  h3_cell: null,
});

function setup(rows: AssetPosition[] = []) {
  const latest = vi.fn(async (q: LatestQuery) => rows.filter((r) => !q.filter || q.filter(r)).slice(0, q.limit));
  const near = vi.fn(async (q: NearQuery) => rows.slice(0, q.limit).map((position, i) => ({ position, distanceM: 100 * (i + 1) + 0.123 })));
  const store: LatestPositionStore = { latest, near, ping: async () => {} };
  const inArea = vi.fn(async (_q: AreaQuery) => []);
  const track = vi.fn(async () => ({
    asset: { asset_key: "sim:a", asset_id: "x", source: "sim", external_id: "a", asset_type: "vehicle", callsign: null },
    fixes: [
      { ts: "2026-12-19T11:00:00.000Z", lat: 1, lon: 2, speed_mps: null, heading_deg: null, altitude_m: null, h3_cell: null },
      { ts: "2026-12-19T11:01:00.000Z", lat: 1, lon: 2, speed_mps: null, heading_deg: null, altitude_m: null, h3_cell: null },
    ],
  }));
  const history: HistoryStore = { inArea, track, ping: async () => {} };
  const app = buildQueryApi({ store, history, now: () => NOW, maxLimit: 100 });
  return { app, latest, near, inArea, track };
}

describe("GET /v1/assets/near", () => {
  it("answers current positions nearest first with distances", async () => {
    const { app, near } = setup([pos("a", 90.4, 23.8)]);
    const res = await app.inject({ url: "/v1/assets/near?lon=90.4&lat=23.8&radius_m=5000&source=sim&limit=10" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["server-timing"]).toMatch(/^app;dur=/);
    const body = res.json();
    expect(body).toMatchObject({ mode: "current", count: 1, truncated: false });
    expect(body.assets[0]).toMatchObject({ asset_key: "sim:a", distance_m: 100.1 });
    expect(near).toHaveBeenCalledWith({ lon: 90.4, lat: 23.8, radiusM: 5000, maxAgeSeconds: 900, sources: ["sim"], limit: 11 });
  });

  it("defaults the radius to 5 km and goes to history when given a time", async () => {
    const { app, inArea, near } = setup();
    const res = await app.inject({ url: "/v1/assets/near?lon=1&lat=2&from=2026-12-19T10:00:00Z" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ mode: "history", from: "2026-12-19T10:00:00.000Z", to: NOW.toISOString() });
    expect(inArea.mock.calls[0]![0].area).toEqual({ kind: "circle", lon: 1, lat: 2, radiusM: 5000 });
    expect(near).not.toHaveBeenCalled();
  });

  it.each([
    "lat=2",
    "lon=1&lat=91",
    "lon=1&lat=2&radius_m=0",
    "lon=1&lat=2&from=yesterday",
    "lon=1&lat=2&from=2026-12-19T13:00:00Z",
    "lon=1&lat=2&from=2026-12-01T00:00:00Z",
  ])("rejects %s", async (q) => {
    const { app } = setup();
    const res = await app.inject({ url: `/v1/assets/near?${q}` });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_query");
  });
});

describe("POST /v1/assets/within", () => {
  const polygon = { type: "Polygon", coordinates: [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]] };

  it("filters current positions by the exact polygon", async () => {
    const { app, latest } = setup([pos("in", 5, 5), pos("out", 11, 5)]);
    const res = await app.inject({ method: "POST", url: "/v1/assets/within", payload: { polygon, source: ["sim"], max_age: 60 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().assets.map((a: AssetPosition) => a.external_id)).toEqual(["in"]);
    expect(latest.mock.calls[0]![0]).toMatchObject({
      bbox: { minLon: 0, minLat: 0, maxLon: 10, maxLat: 10 },
      maxAgeSeconds: 60,
      sources: ["sim"],
    });
  });

  it("sends a polygon with a time window to history", async () => {
    const { app, inArea } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/v1/assets/within",
      payload: { polygon, from: "2026-12-19T11:00:00Z", to: "2026-12-19T11:30:00Z" },
    });
    expect(res.statusCode).toBe(200);
    expect(inArea.mock.calls[0]![0]).toMatchObject({ area: { kind: "polygon" }, limit: 101 });
  });

  it("rejects a bad polygon", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "POST", url: "/v1/assets/within", payload: { polygon: { type: "Point" } } });
    expect(res.statusCode).toBe(400);
    expect(res.json().detail).toContain("polygon:");
  });
});

describe("GET /v1/assets/h3", () => {
  const cell7 = latLngToCell(23.81, 90.41, 7);

  it("filters current positions by the k-ring", async () => {
    const { app } = setup([pos("in", 90.41, 23.81), pos("out", 91.5, 23.81)]);
    const res = await app.inject({ url: `/v1/assets/h3?cell=${cell7}&k=1` });
    expect(res.statusCode).toBe(200);
    expect(res.json().assets.map((a: AssetPosition) => a.external_id)).toEqual(["in"]);
  });

  it("expands a coarser cell to stored-resolution children for history", async () => {
    const { app, inArea } = setup();
    const res = await app.inject({ url: `/v1/assets/h3?cell=${cell7}&k=0&from=2026-12-19T11:00:00Z` });
    expect(res.statusCode).toBe(200);
    const area = inArea.mock.calls[0]![0].area;
    expect(area.kind === "cells" && area.cells).toHaveLength(7);
  });

  it("refuses history finer than the stored resolution or too many cells", async () => {
    const { app } = setup();
    const fine = latLngToCell(23.81, 90.41, 9);
    expect((await app.inject({ url: `/v1/assets/h3?cell=${fine}&from=2026-12-19T11:00:00Z` })).statusCode).toBe(400);
    const coarse = latLngToCell(23.81, 90.41, 2);
    expect((await app.inject({ url: `/v1/assets/h3?cell=${coarse}&k=3&from=2026-12-19T11:00:00Z` })).statusCode).toBe(400);
  });
});

describe("GET /v1/assets/:asset/history", () => {
  it("returns a track for an asset key, oldest first by default", async () => {
    const { app, track } = setup();
    const res = await app.inject({ url: "/v1/assets/sim%3Aa/history?from=2026-12-19T10:00:00Z&limit=1" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ asset: { asset_key: "sim:a" }, order: "asc", count: 1, truncated: true });
    expect(track).toHaveBeenCalledWith({ asset: "sim:a", from: new Date("2026-12-19T10:00:00Z"), to: NOW, limit: 2, order: "asc" });
  });

  it("answers 404 for an unknown asset", async () => {
    const { app, track } = setup();
    track.mockResolvedValueOnce(null as never);
    expect((await app.inject({ url: "/v1/assets/sim:zzz/history" })).statusCode).toBe(404);
  });
});

describe("history SQL", () => {
  const from = new Date("2026-12-19T11:00:00Z");
  const to = new Date("2026-12-19T12:00:00Z");

  it("reads a track by asset and time on the (asset_id, ts) index", () => {
    const { text, values } = buildTrackSql("id", { asset: "sim:a", from, to, limit: 5, order: "desc" });
    expect(text).toContain("t.asset_id = $1 AND t.ts >= $2 AND t.ts < $3");
    expect(text).toContain("ORDER BY t.ts DESC");
    expect(values).toEqual(["id", from, to, 5]);
  });

  it("uses an envelope and ST_DWithin for circles, two envelopes across 180°", () => {
    const one = buildAreaSql({ area: { kind: "circle", lon: 90, lat: 23, radiusM: 5000 }, from, to, sources: ["sim"], limit: 10 });
    expect(one.text.match(/ST_MakeEnvelope/g)).toHaveLength(1);
    expect(one.text).toContain("ST_DWithin(t.geom::geography");
    expect(one.text).toContain("distance_m ASC");
    expect(one.values.at(-1)).toBe(10);
    const two = buildAreaSql({ area: { kind: "circle", lon: 179.99, lat: 0, radiusM: 5000 }, from, to, sources: null, limit: 10 });
    expect(two.text.match(/ST_MakeEnvelope/g)).toHaveLength(2);
  });

  it("wraps a polygon across 180° and matches H3 cells as BIGINT", () => {
    const poly = buildAreaSql({
      area: { kind: "polygon", polygon: { rings: [], crossesAntimeridian: true, bbox: { minLon: 170, minLat: 0, maxLon: -170, maxLat: 1 } } },
      from,
      to,
      sources: null,
      limit: 1,
    });
    expect(poly.text).toContain("ST_WrapX(");
    const cells = buildAreaSql({ area: { kind: "cells", cells: ["1", "2"] }, from, to, sources: null, limit: 1 });
    expect(cells.text).toContain("t.h3_cell = ANY($3::bigint[])");
  });

  it("reads asset references", () => {
    expect(parseAssetRef("opensky:4b1805")).toEqual({ source: "opensky", externalId: "4b1805" });
    expect(parseAssetRef("fleet:a:b")).toEqual({ source: "fleet", externalId: "a:b" });
    expect(parseAssetRef("1B4E28BA-2FA1-11D2-883F-0016D3CCA427")).toEqual({ id: "1b4e28ba-2fa1-11d2-883f-0016d3cca427" });
    expect(parseAssetRef("nocolon")).toBeNull();
  });
});
