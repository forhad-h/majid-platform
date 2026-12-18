import { describe, expect, it, vi } from "vitest";
import { buildQueryApi } from "./app.ts";
import { parseBBox, splitAntimeridian } from "./bbox.ts";
import { buildLatestSql, type AssetPosition, type LatestPositionStore, type LatestQuery } from "./store.ts";

const asset = (i: number): AssetPosition => ({
  asset_id: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
  source: "opensky",
  external_id: `abc${i}`,
  asset_type: "aircraft",
  callsign: `SIM${i}`,
  ts: "2026-12-18T16:00:00.000Z",
  lat: 46.5,
  lon: 8.1,
  speed_mps: 200,
  heading_deg: 90,
  altitude_m: 9000,
  h3_cell: "613196571542274047",
});

function setup(rows: AssetPosition[] = [asset(1)], store?: Partial<LatestPositionStore>) {
  const latest = vi.fn(async (q: LatestQuery) => rows.slice(0, q.limit));
  const ping = vi.fn(async () => {});
  const app = buildQueryApi({
    store: { latest, ping, ...store },
    maxLimit: 3,
    now: () => new Date("2026-12-18T16:00:05Z"),
    corsOrigins: ["http://localhost:5173"],
  });
  return { app, latest, ping };
}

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

describe("buildLatestSql", () => {
  it("binds every value and uses one envelope for a normal box", () => {
    const { text, values } = buildLatestSql({
      bbox: { minLon: 5, minLat: 45, maxLon: 10, maxLat: 48 },
      maxAgeSeconds: 900,
      sources: ["opensky"],
      limit: 11,
    });
    expect(values).toEqual([900, 5, 45, 10, 48, ["opensky"], 11]);
    expect(text.match(/ST_MakeEnvelope/g)).toHaveLength(1);
    expect(text).toContain("source = ANY($6::text[])");
    expect(text).toContain("LIMIT $7");
  });

  it("ORs two envelopes across the antimeridian", () => {
    const { text, values } = buildLatestSql({
      bbox: { minLon: 170, minLat: -10, maxLon: -170, maxLat: 10 },
      maxAgeSeconds: 60,
      sources: null,
      limit: 5,
    });
    expect(text.match(/ST_MakeEnvelope/g)).toHaveLength(2);
    expect(text).toContain(" OR ");
    expect(values).toEqual([60, 170, -10, 180, 10, -180, -10, -170, 10, 5]);
  });

  it("has no spatial filter without a box", () => {
    const { text, values } = buildLatestSql({ bbox: null, maxAgeSeconds: 900, sources: null, limit: 1 });
    expect(text).not.toContain("ST_MakeEnvelope");
    expect(values).toEqual([900, 1]);
  });
});

describe("GET /v1/assets/latest", () => {
  it("returns positions with server time and passes the query to the store", async () => {
    const { app, latest } = setup();
    const res = await app.inject({ url: "/v1/assets/latest?bbox=5.9,45.8,10.5,47.8&source=opensky,sim&max_age=120" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({ server_time: "2026-12-18T16:00:05.000Z", count: 1, truncated: false, assets: [asset(1)] });
    expect(latest).toHaveBeenCalledWith({
      bbox: { minLon: 5.9, minLat: 45.8, maxLon: 10.5, maxLat: 47.8 },
      maxAgeSeconds: 120,
      sources: ["opensky", "sim"],
      limit: 3 + 1,
    });
  });

  it("defaults to no box, 15 minutes and the smaller of 2000 and the max", async () => {
    const { app, latest } = setup();
    await app.inject({ url: "/v1/assets/latest" });
    expect(latest).toHaveBeenCalledWith({ bbox: null, maxAgeSeconds: 900, sources: null, limit: 4 });
  });

  it("marks a result cut at the limit as truncated", async () => {
    const { app } = setup([asset(1), asset(2), asset(3), asset(4)]);
    const body = (await app.inject({ url: "/v1/assets/latest?limit=2" })).json();
    expect(body.count).toBe(2);
    expect(body.truncated).toBe(true);
  });

  it.each([
    "bbox=1,2,3",
    "bbox=0,10,1,5",
    "limit=0",
    "limit=4",
    "max_age=0",
    "max_age=3601",
    "source=bad%20name",
    "source=,",
  ])("rejects %s", async (q) => {
    const { app, latest } = setup();
    const res = await app.inject({ url: `/v1/assets/latest?${q}` });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_query");
    expect(latest).not.toHaveBeenCalled();
  });

  it("returns 503 when the store fails", async () => {
    const { app } = setup([], { latest: async () => Promise.reject(new Error("db down")) });
    expect((await app.inject({ url: "/v1/assets/latest" })).statusCode).toBe(503);
  });

  it("sets CORS headers only for allowed origins", async () => {
    const { app } = setup();
    const ok = await app.inject({ url: "/v1/assets/latest", headers: { origin: "http://localhost:5173" } });
    expect(ok.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    const other = await app.inject({ url: "/v1/assets/latest", headers: { origin: "https://evil.example" } });
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("health", () => {
  it("reports readiness from the database", async () => {
    const { app, ping } = setup();
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/readyz" })).statusCode).toBe(200);
    ping.mockRejectedValueOnce(new Error("down"));
    expect((await app.inject({ url: "/readyz" })).statusCode).toBe(503);
  });
});
