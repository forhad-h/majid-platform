/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_QUERY_API_BASE?: string;
  readonly VITE_MAP_STYLE_URL?: string;
  readonly VITE_LIVE?: string;
  readonly VITE_LIVE_URL?: string;
  readonly VITE_POLL_MS?: string;
  readonly VITE_MAX_AGE_SECONDS?: string;
  readonly VITE_INITIAL_LON?: string;
  readonly VITE_INITIAL_LAT?: string;
  readonly VITE_INITIAL_ZOOM?: string;
  readonly VITE_OIDC_ISSUER?: string;
  readonly VITE_OIDC_CLIENT_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
