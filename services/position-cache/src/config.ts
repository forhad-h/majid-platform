import { DEFAULT_H3_RESOLUTION } from "@majid/contracts";

export interface PositionCacheConfig {
  groupId: string;
  h3Resolution: number;
  partitionsConsumedConcurrently: number;
  fromBeginning: boolean;
  /** Assets with no fix for this long leave the cache. */
  retentionSeconds: number;
  pruneEveryMs: number;
  /** Fill an empty cache from TimescaleDB's latest positions on start. */
  warmFromDatabase: boolean;
}

const int = (v: string | undefined, fallback: number, name: string, min: number, max: number) => {
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}, got ${v}`);
  return n;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PositionCacheConfig {
  return {
    groupId: env.POSITION_CACHE_GROUP_ID ?? "position-cache",
    h3Resolution: int(env.H3_RESOLUTION, DEFAULT_H3_RESOLUTION, "H3_RESOLUTION", 0, 15),
    partitionsConsumedConcurrently: int(env.POSITION_CACHE_CONCURRENCY, 3, "POSITION_CACHE_CONCURRENCY", 1, 64),
    // A new group starts at the newest messages: live sources refresh every asset
    // within seconds, and replaying the topic's whole history would only be overwritten.
    fromBeginning: (env.POSITION_CACHE_FROM_BEGINNING ?? "false") === "true",
    retentionSeconds: int(env.POSITION_RETENTION_SECONDS, 3600, "POSITION_RETENTION_SECONDS", 60, 7 * 86400),
    pruneEveryMs: 30_000,
    warmFromDatabase: (env.POSITION_CACHE_WARM ?? "true") !== "false",
  };
}
