import { readFile } from "node:fs/promises";
import type { BoundingBox, StatesResponse, StateVector } from "./opensky.ts";

export interface StatesSource {
  fetchStates(): Promise<StatesResponse>;
}

/** OpenSky answered 429: wait the number of seconds it gave before trying again. */
export class RateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`OpenSky rate limit reached; retry after ${retryAfterSeconds}s`);
  }
}

export interface OpenSkyClientOptions {
  baseUrl?: string;
  bbox: BoundingBox | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Anonymous client for GET /api/states/all. */
export class OpenSkyClient implements StatesSource {
  /** Credits left today, from the last X-Rate-Limit-Remaining header. */
  remainingCredits: number | null = null;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: OpenSkyClientOptions) {
    this.baseUrl = opts.baseUrl ?? "https://opensky-network.org/api";
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  url(): string {
    const u = new URL(`${this.baseUrl}/states/all`);
    const b = this.opts.bbox;
    if (b) {
      u.searchParams.set("lamin", String(b.lamin));
      u.searchParams.set("lomin", String(b.lomin));
      u.searchParams.set("lamax", String(b.lamax));
      u.searchParams.set("lomax", String(b.lomax));
    }
    return u.toString();
  }

  async fetchStates(): Promise<StatesResponse> {
    const res = await this.fetchImpl(this.url(), {
      headers: { accept: "application/json", "user-agent": "majid-platform/0.1 (opensky-adapter)" },
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 20_000),
    });
    const remaining = res.headers.get("x-rate-limit-remaining");
    if (remaining != null && remaining !== "" && Number.isFinite(Number(remaining))) {
      this.remainingCredits = Number(remaining);
    }
    if (res.status === 429) {
      const retry = Number(res.headers.get("x-rate-limit-retry-after-seconds") ?? 300);
      throw new RateLimitedError(Number.isFinite(retry) && retry > 0 ? retry : 300);
    }
    if (!res.ok) throw new Error(`OpenSky returned HTTP ${res.status}`);
    return (await res.json()) as StatesResponse;
  }
}

const EARTH_M_PER_DEG = 111_320;

/**
 * Replays a saved /states/all response as if it were live: every call moves each
 * aircraft forward along its track at its speed (dead reckoning) and stamps it with
 * the current time. Lets the pipeline run with no network access to OpenSky.
 */
export class FixtureSource implements StatesSource {
  private base: StatesResponse | null = null;
  private startedAt: number | null = null;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {}

  async fetchStates(): Promise<StatesResponse> {
    this.base ??= JSON.parse(await readFile(this.path, "utf8")) as StatesResponse;
    const nowMs = this.now();
    this.startedAt ??= nowMs;
    const dtSec = (nowMs - this.startedAt) / 1000;
    const nowSec = Math.floor(nowMs / 1000);
    return {
      time: nowSec,
      states: (this.base.states ?? []).map((sv) => advance(sv, dtSec, nowSec)),
    };
  }
}

export function advance(sv: StateVector, dtSec: number, nowSec: number): StateVector {
  const out = [...sv] as StateVector;
  const lat = sv[6];
  const lon = sv[5];
  const v = sv[9];
  const track = sv[10];
  if (lat != null && lon != null && v != null && track != null && !sv[8]) {
    const d = v * dtSec;
    const rad = (track * Math.PI) / 180;
    const newLat = Math.max(-89.9, Math.min(89.9, lat + (d * Math.cos(rad)) / EARTH_M_PER_DEG));
    let newLon = lon + (d * Math.sin(rad)) / (EARTH_M_PER_DEG * Math.cos((lat * Math.PI) / 180));
    newLon = ((((newLon + 180) % 360) + 360) % 360) - 180;
    out[6] = newLat;
    out[5] = newLon;
  }
  if (sv[3] != null) out[3] = nowSec;
  out[4] = nowSec;
  return out;
}
