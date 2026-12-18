# ADR 0002: The first live map

Date: 2026-12-18 · Status: accepted

## Context

Plan 02 puts the aircraft from the Phase 1 slice on a map. Plan 03 brings Redis
and WebSocket push, so this map has to work with what exists today (TimescaleDB
and the `asset_latest_position` view) without building anything plan 03 replaces.

## Decisions

1. **A separate read service, `services/query-api`.** Fastify, like the gateway,
   but on its own port (8090) so reads and writes scale apart. Its one endpoint,
   `GET /v1/assets/latest?bbox=minLon,minLat,maxLon,maxLat`, reads the view behind
   a small `LatestPositionStore` interface. Plan 03 swaps in a Redis GEO store
   behind the same interface; plan 04 adds the other geospatial queries here.
2. **The bbox follows the GeoJSON order** (`minLon,minLat,maxLon,maxLat`). A box
   with `minLon > maxLon` crosses the antimeridian and is split into two
   envelopes. Results are the newest fixes first, capped by `limit` (default 2000,
   most 5000), with `truncated` set when the cap cut the list. Fixes older than
   `max_age` seconds (default 900, most 3600, the view's window) are left out.
3. **The map polls every 5 seconds** (TanStack Query, `refetchInterval`) for the
   visible area, padded by 15% and snapped to a quarter-degree grid so small pans
   reuse the same query. Push replaces polling in plan 03.
4. **Dead reckoning between polls.** Each aircraft is drawn moved along its heading
   at its speed for the time since its fix, capped at 30 seconds, using the
   server's clock (`server_time`) so a wrong browser clock doesn't shift it. OpenSky
   reports every few seconds at best (minutes when anonymous), so without this the
   map would jump. The details panel says the position is projected.
5. **React 18, MapLibre GL and deck.gl** as the README says, glued with
   `react-map-gl` and deck.gl's `MapboxOverlay`. Icons lie flat on the map
   (`billboard: false`) so a heading stays true to north when the map rotates.
6. **No basemap key.** The default style is OpenFreeMap's Positron (free, no key),
   set by `VITE_MAP_STYLE_URL`. If the style can't be loaded, the map uses a built-in
   offline style (background and a lat/lon grid) so assets still draw.
7. **The dev map calls the API through Vite's `/api` proxy**, so no CORS setup is
   needed. `QUERY_API_CORS_ORIGINS` allows direct browser calls when the map is
   hosted elsewhere.
8. **MapLibre's worker URL is set explicitly.** MapLibre 6 looks for its worker
   next to its own module, which Vite renames; without `setWorkerUrl` no GeoJSON or
   vector tiles draw.

## Consequences

- The view does `DISTINCT ON` over the last hour of telemetry before the box filter,
  so read cost grows with the hour's volume, not the box. That is fine for OpenSky's
  hundreds of aircraft and is what plan 03's Redis cache removes.
- Each browser polls on its own; many viewers multiply database reads until plan 03.
