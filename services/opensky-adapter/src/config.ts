import type { OpenSkyBox } from "bayt-al-hikma/geo";
import type { OpenSkyCredentials } from "bayt-al-hikma/opensky";

export interface AdapterConfig {
  bbox: OpenSkyBox | null;
  /** OAuth2 client credentials for a registered OpenSky account; anonymous without. */
  credentials: OpenSkyCredentials | null;
  dailyCredits: number;
  requestedIntervalMs: number | null;
  fixturePath: string | null;
  assetSource: string;
}

function num(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const v = env[name];
  if (v == null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got ${v}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AdapterConfig {
  const parts = ["OPENSKY_LAMIN", "OPENSKY_LOMIN", "OPENSKY_LAMAX", "OPENSKY_LOMAX"].map((k) => num(env, k));
  let bbox: OpenSkyBox | null;
  if (parts.every((p) => p === undefined)) {
    // Default: Switzerland, OpenSky's own documentation example (about 9 sq deg, 1 credit).
    bbox = { lamin: 45.8, lomin: 5.9, lamax: 47.8, lomax: 10.5 };
  } else if (parts.every((p) => p !== undefined)) {
    const [lamin, lomin, lamax, lomax] = parts as number[];
    bbox = { lamin: lamin!, lomin: lomin!, lamax: lamax!, lomax: lomax! };
    if (bbox.lamin >= bbox.lamax || bbox.lomin >= bbox.lomax) throw new Error("bounding box min must be below max");
  } else {
    throw new Error("set all four of OPENSKY_LAMIN, OPENSKY_LOMIN, OPENSKY_LAMAX, OPENSKY_LOMAX, or none");
  }
  if (env.OPENSKY_GLOBAL === "true") bbox = null;
  const fixturePath = env.OPENSKY_FIXTURE || null;
  const interval = num(env, "OPENSKY_POLL_INTERVAL_SECONDS");
  const clientId = env.OPENSKY_CLIENT_ID;
  const clientSecret = env.OPENSKY_CLIENT_SECRET;
  return {
    bbox,
    credentials: clientId && clientSecret ? { clientId, clientSecret } : null,
    dailyCredits: num(env, "OPENSKY_DAILY_CREDITS") ?? 400,
    requestedIntervalMs: interval != null ? interval * 1000 : null,
    fixturePath,
    // Replayed data is kept apart from real OpenSky data.
    assetSource: env.OPENSKY_ASSET_SOURCE ?? (fixturePath ? "opensky-sim" : "opensky"),
  };
}
