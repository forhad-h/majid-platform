/**
 * Warming an empty position cache from TimescaleDB (after a Redis restart).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TelemetryEvent } from "@majid/contracts";
import { createPool, migrate, type Pool } from "@majid/db";
import { createRedis, PositionCache } from "@majid/positions";
import type { Redis } from "ioredis";
import { warmFromDatabase } from "../../services/position-cache/src/warm.ts";
import { TelemetryRepository } from "../../services/telemetry-writer/src/repository.ts";

const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SRC = `itw-${run}`;
const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
const event = (id: string, lat: number, secondsAgo: number): TelemetryEvent => ({
  schema_version: 1,
  event_id: `${id}:${secondsAgo}`,
  source: SRC,
  external_id: id,
  asset_type: "vehicle",
  ts: ago(secondsAgo),
  lat,
  lon: 90.4,
});

let pool: Pool;
let redis: Redis;
let cache: PositionCache;

beforeAll(async () => {
  pool = createPool();
  await migrate(pool);
  await new TelemetryRepository(pool, 8).write([event("a", 23.7, 600), event("a", 23.8, 60), event("b", 23.9, 120)]);
  redis = createRedis();
  cache = new PositionCache(redis, `itw-${run}:`);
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

describe("warmFromDatabase", () => {
  it("loads each asset's latest fix and never overwrites a newer live one", async () => {
    // A live fix of b, newer than the database's, arrived first.
    await cache.apply([{ asset_key: `${SRC}:b`, asset_id: null, source: SRC, external_id: "b", asset_type: "vehicle", callsign: null,
      ts: ago(1), lat: 24, lon: 90.4, speed_mps: null, heading_deg: null, altitude_m: null, h3_cell: null }]);
    await warmFromDatabase(pool, cache, 3600);
    const found = await cache.search({ bbox: null, maxAgeSeconds: 3600, sources: [SRC], limit: 10 });
    const byId = Object.fromEntries(found.map((f) => [f.external_id, f]));
    expect(byId.a).toMatchObject({ lat: 23.8, asset_id: null, asset_key: `${SRC}:a` });
    expect(byId.a!.h3_cell).toMatch(/^\d+$/);
    expect(byId.b).toMatchObject({ lat: 24 });
  });
});
