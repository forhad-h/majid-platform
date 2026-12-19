import { Redis, type RedisOptions } from "ioredis";
import { bboxContains, enclosingCircle, haversineM, splitAntimeridian, type BBox } from "@majid/geo";
import type { PositionFix } from "./fix.ts";
import { chunk, encodeUpdate } from "./updates.ts";

export function redisUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.REDIS_URL ?? "redis://localhost:6379";
}

export function createRedis(url = redisUrlFromEnv(), opts: RedisOptions = {}): Redis {
  return new Redis(url, { maxRetriesPerRequest: 3, enableAutoPipelining: true, ...opts });
}

export interface PositionKeys {
  /** GEO set: member = asset key. */
  geo: string;
  /** Sorted set: member = asset key, score = fix time (ms). Guards order and drives expiry. */
  ts: string;
  /** Hash: field = asset key, value = the last fix as JSON. */
  last: string;
  /** Pub/sub channel for applied fixes. */
  channel: string;
}

/**
 * Key names. The `{pos}` hash tag keeps the three keys in one Redis Cluster slot,
 * which the Lua scripts need.
 */
export function positionKeys(prefix = "majid:"): PositionKeys {
  return {
    geo: `${prefix}{pos}:geo`,
    ts: `${prefix}{pos}:ts`,
    last: `${prefix}{pos}:last`,
    channel: `${prefix}pos:updates`,
  };
}

/** Redis GEO only indexes latitudes within this range (Web Mercator). */
const GEO_MAX_LAT = 85.05112878;
const clampLat = (lat: number) => Math.max(-GEO_MAX_LAT, Math.min(GEO_MAX_LAT, lat));

// Applies a fix only when it is newer than the cached one, so redelivered or
// out-of-order messages never move an asset backwards. Returns 1 if applied.
const APPLY_LUA = `
local cur = redis.call('ZSCORE', KEYS[2], ARGV[1])
if cur and tonumber(cur) >= tonumber(ARGV[2]) then return 0 end
redis.call('GEOADD', KEYS[1], ARGV[3], ARGV[4], ARGV[1])
redis.call('ZADD', KEYS[2], ARGV[2], ARGV[1])
redis.call('HSET', KEYS[3], ARGV[1], ARGV[5])
return 1`;

// Removes up to ARGV[2] assets whose last fix is older than ARGV[1] (ms).
const PRUNE_LUA = `
local m = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', '(' .. ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
if #m == 0 then return 0 end
redis.call('ZREM', KEYS[2], unpack(m))
redis.call('ZREM', KEYS[1], unpack(m))
redis.call('HDEL', KEYS[3], unpack(m))
return #m`;

type ScriptRedis = Redis & {
  positionApply(geo: string, ts: string, last: string, member: string, tsMs: number, lon: number, lat: number, json: string): Promise<number>;
  positionPrune(geo: string, ts: string, last: string, cutoffMs: number, batch: number): Promise<number>;
};

export interface SearchQuery {
  bbox: BBox | null;
  maxAgeSeconds: number;
  sources: string[] | null;
  limit: number;
  /**
   * An exact test applied after the box, age and source filters, for shapes the box
   * only covers (a polygon, a set of H3 cells). The box must hold every match.
   */
  filter?: (f: PositionFix) => boolean;
}

export interface NearbyQuery {
  lon: number;
  lat: number;
  radiusM: number;
  maxAgeSeconds: number;
  sources: string[] | null;
  limit: number;
}

/** A fix with its great-circle distance from the query point. */
export interface NearbyFix {
  fix: PositionFix;
  distanceM: number;
}

/** Above this radius a box search reads the recent-fix index instead of GEOSEARCH. */
export const WIDE_BOX_RADIUS_M = 2_500_000;
/**
 * Boxes reaching past this latitude also read the recent-fix index: Redis radius
 * searches get unreliable near the poles, where the GEO index is clamped.
 */
export const POLAR_LAT = 80;

/**
 * The current-position cache in Redis: a GEO set and a hash of the last fix per
 * asset, plus a sorted set of fix times that keeps updates in order and lets old
 * assets expire. Writes go through Lua so each asset's three entries change together.
 */
export class PositionCache {
  readonly keys: PositionKeys;
  private readonly r: ScriptRedis;

  constructor(redis: Redis, prefix?: string) {
    this.keys = positionKeys(prefix);
    redis.defineCommand("positionApply", { numberOfKeys: 3, lua: APPLY_LUA });
    redis.defineCommand("positionPrune", { numberOfKeys: 3, lua: PRUNE_LUA });
    this.r = redis as ScriptRedis;
  }

  /** Writes the fixes that are newer than what the cache holds; returns those. */
  async apply(fixes: PositionFix[]): Promise<PositionFix[]> {
    if (fixes.length === 0) return [];
    const { geo, ts, last } = this.keys;
    const results = await Promise.all(
      fixes.map((f) =>
        this.r.positionApply(geo, ts, last, f.asset_key, Date.parse(f.ts), f.lon, clampLat(f.lat), JSON.stringify(f)),
      ),
    );
    return fixes.filter((_, i) => results[i] === 1);
  }

  /** Publishes applied fixes to the update channel, in messages of at most 500. */
  async publish(fixes: PositionFix[], publisher: Redis = this.r): Promise<number> {
    let receivers = 0;
    for (const part of chunk(fixes, 500)) receivers = await publisher.publish(this.keys.channel, encodeUpdate(part));
    return receivers;
  }

  /** Drops assets whose last fix is older than the retention. Returns how many. */
  async prune(retentionSeconds: number, nowMs = Date.now()): Promise<number> {
    const { geo, ts, last } = this.keys;
    const cutoff = nowMs - retentionSeconds * 1000;
    let total = 0;
    for (;;) {
      const n = await this.r.positionPrune(geo, ts, last, cutoff, 500);
      total += n;
      if (n < 500) return total;
    }
  }

  /** Assets in the cache. */
  async size(): Promise<number> {
    return this.r.zcard(this.keys.ts);
  }

  async ping(): Promise<void> {
    await this.r.ping();
  }

  /**
   * Assets whose latest fix lies within `radiusM` of a point, nearest first, newer
   * than maxAgeSeconds. GEOSEARCH returns the candidates in distance order, so the
   * fixes are read only until the limit is met. Distances are measured again on the
   * fix's true position (the GEO index clamps latitude near the poles). Large circles
   * and circles reaching past 80° latitude read the recent-fix index instead.
   */
  async nearby(q: NearbyQuery, nowMs = Date.now()): Promise<NearbyFix[]> {
    const minTs = nowMs - q.maxAgeSeconds * 1000;
    const sources = q.sources ? new Set(q.sources) : null;
    const reachesPole = Math.abs(q.lat) + q.radiusM / 111_000 > POLAR_LAT;
    const keep = (f: PositionFix): NearbyFix | null => {
      if (sources && !sources.has(f.source)) return null;
      const distanceM = haversineM(q.lon, q.lat, f.lon, f.lat);
      return distanceM <= q.radiusM ? { fix: f, distanceM } : null;
    };

    if (reachesPole || q.radiusM > WIDE_BOX_RADIUS_M) {
      const members = await this.r.zrangebyscore(this.keys.ts, minTs, "+inf");
      const out: NearbyFix[] = [];
      for (const part of chunk(members, 1000)) {
        for (const v of await this.r.hmget(this.keys.last, ...part)) {
          const hit = v ? keep(JSON.parse(v) as PositionFix) : null;
          if (hit) out.push(hit);
        }
      }
      return out.sort((a, b) => a.distanceM - b.distanceM).slice(0, q.limit);
    }

    // Pad the radius a little: Redis measures on a slightly different sphere.
    const found = (await this.r.call(
      "GEOSEARCH", this.keys.geo, "FROMLONLAT", q.lon, q.lat, "BYRADIUS", Math.ceil(q.radiusM * 1.001 + 1), "m", "ASC",
    )) as string[];
    const out: NearbyFix[] = [];
    // Small first read: a nearby query usually wants few assets.
    let size = Math.min(Math.max(q.limit * 2, 64), 1000);
    for (let i = 0; i < found.length && out.length < q.limit; ) {
      const part = found.slice(i, i + size);
      i += part.length;
      size = 1000;
      const scores = (await this.r.call("ZMSCORE", this.keys.ts, ...part)) as (string | null)[];
      const fresh = part.filter((_, j) => scores[j] != null && Number(scores[j]) >= minTs);
      if (fresh.length === 0) continue;
      for (const v of await this.r.hmget(this.keys.last, ...fresh)) {
        const hit = v ? keep(JSON.parse(v) as PositionFix) : null;
        if (hit) out.push(hit);
      }
    }
    return out.sort((a, b) => a.distanceM - b.distanceM).slice(0, q.limit);
  }

  /**
   * Latest fixes in the box (or everywhere), newer than maxAgeSeconds, newest first.
   * Candidates come from GEOSEARCH around each box (or the recent-fix index for wide
   * boxes) and are then filtered by the exact box, age and source.
   */
  async search(q: SearchQuery, nowMs = Date.now()): Promise<PositionFix[]> {
    const minTs = nowMs - q.maxAgeSeconds * 1000;
    const scored = new Map<string, number>();

    const circles = q.bbox ? splitAntimeridian(q.bbox).map(enclosingCircle) : [];
    const polar = q.bbox !== null && (q.bbox.maxLat > POLAR_LAT || q.bbox.minLat < -POLAR_LAT);
    if (circles.length === 0 || polar || circles.some((c) => c.radiusM > WIDE_BOX_RADIUS_M)) {
      const flat = await this.r.zrangebyscore(this.keys.ts, minTs, "+inf", "WITHSCORES");
      for (let i = 0; i < flat.length; i += 2) scored.set(flat[i]!, Number(flat[i + 1]));
    } else {
      const members = new Set<string>();
      for (const c of circles) {
        const found = (await this.r.call("GEOSEARCH", this.keys.geo, "FROMLONLAT", c.lon, clampLat(c.lat), "BYRADIUS", Math.ceil(c.radiusM), "m")) as string[];
        for (const m of found) members.add(m);
      }
      const list = [...members];
      for (const part of chunk(list, 1000)) {
        const scores = (await this.r.call("ZMSCORE", this.keys.ts, ...part)) as (string | null)[];
        part.forEach((m, i) => {
          const s = scores[i];
          if (s != null && Number(s) >= minTs) scored.set(m, Number(s));
        });
      }
    }

    // Newest first; read the fixes in that order until the limit is met.
    const ordered = [...scored.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m);
    const out: PositionFix[] = [];
    const sources = q.sources ? new Set(q.sources) : null;
    for (const part of chunk(ordered, 1000)) {
      const values = await this.r.hmget(this.keys.last, ...part);
      for (const v of values) {
        if (!v) continue;
        const f = JSON.parse(v) as PositionFix;
        if (q.bbox && !bboxContains(q.bbox, f.lon, f.lat)) continue;
        if (sources && !sources.has(f.source)) continue;
        if (q.filter && !q.filter(f)) continue;
        out.push(f);
        if (out.length >= q.limit) return out;
      }
    }
    return out;
  }
}
