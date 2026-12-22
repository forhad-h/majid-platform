# ADR 0004: Geospatial queries and the shared package

Date: 2026-12-22 · Status: accepted

## Context

Plan 04 asks for radius, polygon and H3 k-ring queries over current positions and
history, a per-asset history endpoint, and a benchmark on 100K assets with p99 under
100 ms for "all units within 5 km of a point". Meanwhile the five platforms moved
their common code into a shared package, bayt-al-hikma (v0.1.0), so Ibn Majid now
takes its geometry, H3, OpenSky and contract code from there.

## Decisions

1. **Current positions come from the Redis cache, history from TimescaleDB.** The
   area endpoints (`GET /v1/assets/near`, `POST /v1/assets/within`,
   `GET /v1/assets/h3`) answer from the cache; with `from` and/or `to` they answer
   from `telemetry` instead: each asset that had a fix in the area during the window,
   with its last fix there and `fixes_in_area`. A window may span 7 days (1 hour by
   default). `GET /v1/assets/:asset/history` returns one asset's track (by
   `source:external_id` or database id, up to 31 days, 10,000 fixes).
2. **Radius: GEOSEARCH in distance order, read until the limit.** Candidates come
   back nearest first, so the cache reads only as many last-fix records as the limit
   needs. Distances are measured again on the true position (the GEO index clamps
   latitude near the poles); circles reaching past 80° or wider than 2,500 km read
   the recent-fix index instead.
3. **Polygon and H3: the box search plus an exact test.** A polygon's (or k-ring's)
   bounding box goes through the existing box search, and an exact point-in-polygon
   or cell-membership test filters inside the loop, so the limit counts only real
   matches. Polygons whose edges cross the antimeridian are read in longitudes
   0..360 (and cut at 180° with `ST_WrapX` for PostGIS). Polygons are GeoJSON, up to
   2,000 positions; k is at most 50.
4. **History uses the indexes the schema already has.** Circles: an envelope on the
   GiST index, then `ST_DWithin` on geography for metres. Polygons: `ST_Intersects`.
   H3: `h3_cell = ANY(...)` on `(h3_cell, ts)`, with coarser cells expanded to the
   stored resolution (8) and capped at 50,000 cells; finer cells are refused.
5. **An empty cache warms from TimescaleDB on start** (`POSITION_CACHE_WARM`,
   default on), closing the gap in ADR 0003: after a Redis restart the position-cache
   service loads `asset_latest_position` through the same newer-wins apply.
6. **The shared package replaces local copies.** `packages/geo` is gone (bbox, haversine,
   point-in-polygon and H3 come from `bayt-al-hikma/geo` and `/h3`);
   `packages/contracts` re-exports the position event v1 from
   `bayt-al-hikma/contracts` under its Ibn Majid names and keeps topic names; the
   OpenSky adapter uses the shared client, mapping, credit budget, backoff and replay
   (and can use OAuth2 client credentials). What is still local and general enough
   to move: the polygon parsing with antimeridian handling, the k-ring's covering box
   and the circle's box (`services/query-api/src/areas.ts`), and the Redis position
   cache (`packages/positions`).

## Consequences

- Benchmark (`make bench-geo`, report in `docs/benchmarks/04-geo-queries.md`): on
  100K assets and 1.2M history rows, the 5 km radius query has p99 about 20 ms with
  8 concurrent clients and about 6 ms with one; every query stays under 80 ms. CI
  runs the benchmark after the map test and fails if that p99 goes over 100 ms.
- The responses carry a `server-timing` header with the handler's time.
- The Postgres position store answers the area queries by reading the box and
  filtering in the API: correct but slow, as befits a fallback.
