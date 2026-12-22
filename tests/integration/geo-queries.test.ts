/**
 * Plan 04's geospatial queries against the dev stack (`make up`): current positions
 * from the Redis cache (per-run key prefix) and history from TimescaleDB (per-run
 * source names), both through the HTTP API.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { latLngToCell } from "bayt-al-hikma/h3";
import type { TelemetryEvent } from "@majid/contracts";
import { createPool, migrate, type Pool } from "@majid/db";
import { createRedis, PositionCache, type PositionFix } from "@majid/positions";
import type { Redis } from "ioredis";
import { buildQueryApi } from "../../services/query-api/src/app.ts";
import { PgHistoryStore } from "../../services/query-api/src/history.ts";
import { RedisLatestPositionStore } from "../../services/query-api/src/store.ts";
import { TelemetryRepository } from "../../services/telemetry-writer/src/repository.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SRC = `itg-${run}`;
const NOW = Date.now();
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

let redis: Redis;
let cache: PositionCache;
let pool: Pool;
let api: ReturnType<typeof buildQueryApi>;

const fix = (id: string, lon: number, lat: number, secondsAgo = 5): PositionFix => ({
  asset_key: `${SRC}:${id}`,
  asset_id: null,
  source: SRC,
  external_id: id,
  asset_type: "vehicle",
  callsign: null,
  ts: ago(secondsAgo),
  lat,
  lon,
  speed_mps: 10,
  heading_deg: 0,
  altitude_m: null,
  h3_cell: null,
});
const event = (id: string, lon: number, lat: number, secondsAgo: number): TelemetryEvent => ({
  schema_version: 1,
  event_id: `${id}:${secondsAgo}`,
  source: SRC,
  external_id: id,
  asset_type: "vehicle",
  ts: ago(secondsAgo),
  lat,
  lon,
});

// Dhaka centre, and points about 1, 3 and 8 km north of it.
const C = { lon: 90.4125, lat: 23.8103 };
const north = (km: number) => C.lat + km / 111.195;

async function get(url: string) {
  const res = await api.inject({ url });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { mode: string; count: number; assets: { external_id: string; distance_m?: number; fixes_in_area?: number }[] };
}
async function within(payload: object) {
  const res = await api.inject({ method: "POST", url: "/v1/assets/within", payload });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { mode: string; assets: { external_id: string; fixes_in_area?: number }[] };
}
const ids = (b: { assets: { external_id: string }[] }) => b.assets.map((a) => a.external_id);
const sorted = (b: { assets: { external_id: string }[] }) => ids(b).sort();

beforeAll(async () => {
  redis = createRedis();
  cache = new PositionCache(redis, `itg-${run}:`);
  await cache.apply([
    fix("km1", C.lon, north(1)),
    fix("km3", C.lon, north(3)),
    fix("km8", C.lon, north(8)),
    fix("old", C.lon, north(0.5), 3000),
    fix("fiji", 179.99, -17),
    fix("samoa", -179.99, -17),
    fix("pole", 0, 89.9),
  ]);
  pool = createPool();
  await migrate(pool);
  // A van drives north through the centre: 40, 30, 20 and 10 minutes ago.
  await new TelemetryRepository(pool, 8).write([
    event("van", C.lon, north(-6), 2400),
    event("van", C.lon, north(-1), 1800),
    event("van", C.lon, north(0.5), 1200),
    event("van", C.lon, north(6), 600),
    event("ferry", 179.9, -17, 900),
    event("far", 10, 50, 900),
  ]);
  api = buildQueryApi({ store: new RedisLatestPositionStore(cache), history: new PgHistoryStore(pool) });
});

afterAll(async () => {
  if (redis) {
    await redis.del(cache.keys.geo, cache.keys.ts, cache.keys.last);
    redis.disconnect();
  }
  if (pool) {
    await pool.query("DELETE FROM assets WHERE source = $1", [SRC]);
    await pool.end();
  }
});

describe("current positions from the cache", () => {
  it("finds assets within 5 km, nearest first, with distances", async () => {
    const body = await get(`/v1/assets/near?lon=${C.lon}&lat=${C.lat}&radius_m=5000&source=${SRC}`);
    expect(body.mode).toBe("current");
    expect(ids(body)).toEqual(["km1", "km3"]);
    expect(body.assets[0]!.distance_m).toBeGreaterThan(990);
    expect(body.assets[0]!.distance_m).toBeLessThan(1010);
    expect(ids(await get(`/v1/assets/near?lon=${C.lon}&lat=${C.lat}&radius_m=5000&source=${SRC}&max_age=3600`))).toContain("old");
  });

  it("searches across the antimeridian and near a pole", async () => {
    expect(sorted(await get(`/v1/assets/near?lon=179.995&lat=-17&radius_m=5000&source=${SRC}`))).toEqual(["fiji", "samoa"]);
    expect(ids(await get(`/v1/assets/near?lon=10&lat=89.95&radius_m=20000&source=${SRC}`))).toEqual(["pole"]);
  });

  it("filters by a polygon, also one across the antimeridian", async () => {
    const box = (x0: number, y0: number, x1: number, y1: number) => ({
      type: "Polygon",
      coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]],
    });
    expect(sorted(await within({ polygon: box(90.3, 23.8, 90.5, north(5)), source: SRC }))).toEqual(["km1", "km3"]);
    expect(sorted(await within({ polygon: box(179.9, -18, -179.9, -16), source: SRC }))).toEqual(["fiji", "samoa"]);
  });

  it("filters by an H3 k-ring", async () => {
    const cell = latLngToCell(north(1), C.lon, 8);
    expect(ids(await get(`/v1/assets/h3?cell=${cell}&k=0&source=${SRC}`))).toEqual(["km1"]);
    expect(sorted(await get(`/v1/assets/h3?cell=${latLngToCell(C.lat, C.lon, 6)}&k=1&source=${SRC}`))).toEqual(["km1", "km3", "km8"]);
  });
});

describe("history from TimescaleDB", () => {
  const since = encodeURIComponent(ago(3600));

  it("returns one asset's track in time order", async () => {
    const res = await api.inject({ url: `/v1/assets/${SRC}:van/history?from=${since}` });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { count: number; fixes: { lat: number }[] };
    expect(body.count).toBe(4);
    expect(body.fixes.map((f) => f.lat)).toEqual([north(-6), north(-1), north(0.5), north(6)].map((x) => expect.closeTo(x, 6)));
    expect((await api.inject({ url: `/v1/assets/${SRC}:nobody/history` })).statusCode).toBe(404);
  });

  it("finds assets that passed within 2 km in the window, with their last fix there", async () => {
    const body = await get(`/v1/assets/near?lon=${C.lon}&lat=${C.lat}&radius_m=2000&source=${SRC}&from=${since}`);
    expect(body.mode).toBe("history");
    expect(body.assets).toHaveLength(1);
    expect(body.assets[0]).toMatchObject({ external_id: "van", fixes_in_area: 2 });
    expect(body.assets[0]!.distance_m).toBeCloseTo(500, -1);
    // A window that ends before the van arrived finds nothing.
    expect((await get(`/v1/assets/near?lon=${C.lon}&lat=${C.lat}&radius_m=2000&source=${SRC}&from=${since}&to=${encodeURIComponent(ago(2000))}`)).count).toBe(0);
  });

  it("answers polygon history, also across the antimeridian", async () => {
    const ferry = await within({
      polygon: { type: "Polygon", coordinates: [[[179.5, -18], [-179.5, -18], [-179.5, -16], [179.5, -16], [179.5, -18]]] },
      source: SRC,
      from: ago(3600),
    });
    expect(ids(ferry)).toEqual(["ferry"]);
  });

  it("answers H3 history at and above the stored resolution", async () => {
    const at8 = latLngToCell(north(0.5), C.lon, 8);
    expect((await get(`/v1/assets/h3?cell=${at8}&k=0&source=${SRC}&from=${since}`)).assets[0]).toMatchObject({ external_id: "van", fixes_in_area: 1 });
    const at6 = latLngToCell(C.lat, C.lon, 6);
    expect(ids(await get(`/v1/assets/h3?cell=${at6}&k=0&source=${SRC}&from=${since}`))).toEqual(["van"]);
  });
});
