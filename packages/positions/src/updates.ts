import type { PositionFix } from "./fix.ts";

/** Message on the Redis pub/sub channel: the fixes that just changed the cache. */
export interface PositionUpdate {
  v: 1;
  /** When the cache applied them, by the updater's clock. */
  at: string;
  fixes: PositionFix[];
}

export function encodeUpdate(fixes: PositionFix[], at = new Date()): string {
  return JSON.stringify({ v: 1, at: at.toISOString(), fixes } satisfies PositionUpdate);
}

/** Parses a channel message; anything unexpected is dropped rather than thrown. */
export function decodeUpdate(raw: string): PositionUpdate | null {
  try {
    const m = JSON.parse(raw) as Partial<PositionUpdate>;
    if (m?.v !== 1 || !Array.isArray(m.fixes)) return null;
    const fixes = m.fixes.filter(
      (f): f is PositionFix =>
        typeof f?.asset_key === "string" && typeof f.lat === "number" && typeof f.lon === "number" && typeof f.ts === "string",
    );
    return { v: 1, at: typeof m.at === "string" ? m.at : new Date().toISOString(), fixes };
  } catch {
    return null;
  }
}

/** Splits a long list so one pub/sub message stays small. */
export function chunk<T>(xs: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}
