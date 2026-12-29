/** Map settings, from VITE_* variables in the repo's root .env. */

const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
};

export const config = {
  /** Base URL of the query API. "/api" goes through Vite's proxy in dev and preview. */
  apiBase: import.meta.env.VITE_QUERY_API_BASE || "/api",
  /** A MapLibre style URL. Without network access the map falls back to an offline grid. */
  mapStyleUrl: import.meta.env.VITE_MAP_STYLE_URL || "https://tiles.openfreemap.org/styles/positron",
  /**
   * The live gateway's WebSocket path or URL. "/live" goes through Vite's proxy.
   * VITE_LIVE=false turns push off and the map polls the query API.
   */
  liveUrl: import.meta.env.VITE_LIVE === "false" ? null : import.meta.env.VITE_LIVE_URL || "/live",
  /** Polling interval when push is off or the gateway can't be reached. */
  pollMs: num(import.meta.env.VITE_POLL_MS, 5000),
  /** Assets whose last fix is older than this are left off the map. */
  maxAgeSeconds: num(import.meta.env.VITE_MAX_AGE_SECONDS, 900),
  /**
   * Sign-in (OIDC): the provider's issuer and this map's public client. Without
   * an issuer the map has no sign-in and changes go unsigned (the query API's
   * QUERY_API_AUTH=off or optional). With one, drawing needs a signed-in
   * dispatcher, and the query API records who drew what.
   */
  oidcIssuer: import.meta.env.VITE_OIDC_ISSUER || null,
  oidcClientId: import.meta.env.VITE_OIDC_CLIENT_ID || "majid-web",
  /** Initial view: the default OpenSky box in .env (Switzerland). */
  initialView: {
    longitude: num(import.meta.env.VITE_INITIAL_LON, 8.2),
    latitude: num(import.meta.env.VITE_INITIAL_LAT, 46.8),
    zoom: num(import.meta.env.VITE_INITIAL_ZOOM, 6.5),
  },
};
