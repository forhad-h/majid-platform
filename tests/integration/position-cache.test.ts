/**
 * The Redis current-position cache against the dev stack's Redis (`make up`).
 * Keys use a per-run prefix, so this never touches a running dev cache.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRedis, PositionCache, type PositionFix } from "@majid/positions";
import type { Redis } from "ioredis";
import { buildQueryApi } from "../../services/query-api/src/app.ts";
import { RedisLatestPositionStore } from "../../services/query-api/src/store.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const PREFIX = `it-${run}:`;
const NOW = Date.now();
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

let redis: Redis;
let cache: PositionCache;

const fix = (id: string, lon: number, lat: number, secondsAgo: number, source = "sim"): PositionFix => ({
  asset_key: `${source}:${id}`,
  asset_id: null,
  source,
  external_id: id,
  asset_type: "vehicle",
  callsign: id.toUpperCase(),
  ts: ago(secondsAgo),
  lat,
  lon,
  speed_mps: 10,
  heading_deg: 90,
  altitude_m: null,
  h3_cell: null,
});

const keys = (xs: PositionFix[]) => xs.map((f) => f.external_id).sort();
const search = (bbox: [number, number, number, number] | null, maxAgeSeconds = 900, limit = 100, sources: string[] | null = null) =>
  cache.search(
    { bbox: bbox && { minLon: bbox[0], minLat: bbox[1], maxLon: bbox[2], maxLat: bbox[3] }, maxAgeSeconds, sources, limit },
    NOW,
  );

beforeAll(async () => {
  redis = createRedis();
  cache = new PositionCache(redis, PREFIX);
  const applied = await cache.apply([
    fix("zurich", 8.56, 47.45, 5),
    fix("geneva", 6.11, 46.24, 10),
    fix("dhaka", 90.4, 23.84, 10),
    fix("fiji-east", 179.5, -17, 10),
    fix("samoa-west", -179.5, -14, 10),
    fix("stale", 8, 47, 1800),
    fix("bern", 7.44, 46.95, 3, "other"),
    fix("north-pole", 10, 89.5, 20),
  ]);
  expect(applied).toHaveLength(8);
});

afterAll(async () => {
  if (redis) {
    await redis.del(cache.keys.geo, cache.keys.ts, cache.keys.last);
    redis.disconnect();
  }
});

describe("position cache on Redis", () => {
  it("only takes a fix newer than the one it holds", async () => {
    const older = fix("zurich", 0, 0, 60);
    const newer = fix("zurich", 8.57, 47.46, 1);
    expect(await cache.apply([older])).toEqual([]);
    expect(await cache.apply([newer])).toEqual([newer]);
    expect(await cache.apply([newer])).toEqual([]); // redelivery
    const [z] = (await search([5.9, 45.8, 10.5, 47.8])).filter((f) => f.external_id === "zurich");
    expect(z).toMatchObject({ lat: 47.46, lon: 8.57 });
  });

  it("searches a box exactly, newest first", async () => {
    const r = await search([5.9, 45.8, 10.5, 47.8]);
    expect(r.map((f) => f.external_id)).toEqual(["zurich", "bern", "geneva"]);
  });

  it("reads a box across the antimeridian", async () => {
    expect(keys(await search([170, -30, -170, 0]))).toEqual(["fiji-east", "samoa-west"]);
  });

  it("leaves out fixes older than max_age and filters by source", async () => {
    expect(keys(await search([7.9, 46.9, 8.1, 47.1]))).toEqual([]);
    expect(keys(await search([7.9, 46.9, 8.1, 47.1], 3600))).toEqual(["stale"]);
    expect(keys(await search(null, 900, 100, ["other"]))).toEqual(["bern"]);
  });

  it("answers the whole world and wide boxes from the time index", async () => {
    expect(keys(await search(null))).toEqual(["bern", "dhaka", "fiji-east", "geneva", "north-pole", "samoa-west", "zurich"]);
    expect(keys(await search([-180, 0, 180, 90]))).toEqual(["bern", "dhaka", "geneva", "north-pole", "zurich"]);
    expect(await search(null, 900, 2)).toHaveLength(2);
  });

  it("keeps the true latitude of a fix outside the GEO index's range", async () => {
    const [pole] = await search([0, 80, 20, 90]);
    expect(pole).toMatchObject({ external_id: "north-pole", lat: 89.5 });
  });

  it("serves the query API from the cache", async () => {
    const api = buildQueryApi({ store: new RedisLatestPositionStore(cache) });
    const res = await api.inject({ url: "/v1/assets/latest?bbox=5.9,45.8,10.5,47.8&source=sim" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { count: number; assets: PositionFix[] };
    expect(keys(body.assets)).toEqual(["geneva", "zurich"]);
    expect(body.assets[0]).toMatchObject({ asset_key: "sim:zurich", asset_id: null });
    expect((await api.inject({ url: "/readyz" })).statusCode).toBe(200);
  });

  it("prunes assets with no recent fix from all three keys", async () => {
    expect(await cache.prune(900, NOW)).toBe(1);
    expect(await cache.size()).toBe(7);
    expect(await redis.hexists(cache.keys.last, "sim:stale")).toBe(0);
    expect(await redis.zscore(cache.keys.geo, "sim:stale")).toBeNull();
  });
});
