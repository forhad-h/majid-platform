# ADR 0003: Current-position cache and WebSocket push

Date: 2026-12-19 · Status: accepted

## Context

Plan 03 replaces the map's 5-second polling of TimescaleDB (ADR 0002) with push:
a fix should reach every open map within a second of arriving, and the read path
should stop scanning an hour of telemetry per request. The README names Redis GEO
for the current-position cache and a WebSocket gateway with a Redis adapter.

## Decisions

1. **A second consumer group on `telemetry.raw` keeps the cache**
   (`services/position-cache`, group `position-cache`). It runs beside the
   database writer, not after it, so the map hears of a fix without waiting for the
   TimescaleDB insert, and a slow database doesn't slow the map. Invalid messages
   are skipped here; the writer stays the one that dead-letters them. Offsets are
   committed after Redis has the batch. A new group starts at the newest messages
   (`POSITION_CACHE_FROM_BEGINNING=false`): live sources refresh every asset within
   seconds, and replaying the topic's history would only be overwritten.
2. **Three Redis keys per deployment, written together by Lua.** A GEO set
   (member = asset key), a hash of the last fix as JSON, and a sorted set of fix
   times. The apply script only writes a fix newer than the cached one, so
   redelivery or out-of-order partitions never move an asset backwards. The keys
   share the `{pos}` hash tag so the scripts keep working on Redis Cluster. Assets
   with no fix for `POSITION_RETENTION_SECONDS` (default 3600, the view's window)
   are pruned every 30 s. Redis persistence is off in dev: the cache refills from
   live telemetry within seconds.
3. **Assets are identified by `asset_key` (`source:external_id`) on the live
   path.** That is the Kafka key and the unique key of `assets`. The cache reads
   Kafka ahead of the database write, so it doesn't know `assets.id`; `asset_id` is
   now nullable in the API and set only by the Postgres store. The map keys and
   selects assets by `asset_key`. Plan 04's per-asset history can take either.
4. **Box search: GEOSEARCH, then an exact filter.** A box (split at the
   antimeridian) becomes the smallest circle that holds it, searched with
   `GEOSEARCH BYRADIUS`, and candidates are filtered by the exact box, age (via
   `ZMSCORE` on the time index), source and limit, newest first. The whole world,
   boxes wider than a 2,500 km radius and boxes past 80° latitude read the time
   index instead, since radius searches get unreliable near the poles where the GEO
   index is clamped to ±85.05°. The fix's true latitude is kept in the hash. Plan 04
   measures and tunes this path against its p99 target.
5. **Redis pub/sub for fan-out, one channel.** The cache consumer publishes each
   batch of applied fixes (500 per message at most) on `majid:pos:updates`. Each
   gateway process holds one subscriber and filters per client, so gateways scale
   out side by side behind any load balancer, with no sticky sessions. Pub/sub
   rather than Streams because a client that misses messages (reconnect, gateway
   restart) gets a fresh snapshot from the cache on subscribe anyway; there is
   nothing to replay. Every gateway sees every update; when the fleet grows past
   what one process can filter, the channel can be sharded by a coarse H3 cell
   and gateways subscribe only to cells that cover their clients' boxes.
6. **The gateway protocol is snapshot then deltas** (`services/live-gateway`,
   `GET /v1/live`, port 8091; messages in `src/protocol.ts`). The client sends
   `subscribe` with its padded view box after connecting and on every view change;
   the gateway answers with a `snapshot` from the cache (echoing the subscribe's
   `id`, so the client ignores answers to older views), then `delta` frames every
   200 ms with the changed assets and `left` for assets it holds that moved out of
   the box. Changes are coalesced per asset, newest wins, and a flush waits while
   the socket's send buffer is over 1 MB, so a slow client gets fewer, fresher
   frames instead of a growing backlog. Deltas keep to the snapshot's limit. A
   `heartbeat` every 10 s carries the server time (for the map's clock-skew
   correction) and lets the browser notice a dead connection; the gateway also
   pings and drops clients that stop answering. `LIVE_GATEWAY_ORIGINS` can restrict
   browser origins; there is no authentication yet (plan 10).
7. **The map pushes first and polls as a fallback.** `web/src/live.ts` subscribes
   over WebSocket and goes live on the first snapshot. If the socket closes, never
   opens within 5 s, or goes three heartbeats without a frame, the map polls the
   query API every 5 s and reconnects with exponential backoff (1 s up to 30 s,
   with jitter); the first snapshot after reconnecting stops the polling. The
   status line says which mode it is in. `VITE_LIVE=false` polls only. Vite proxies
   `/live` to the gateway (with `ws: true`) as it does `/api`.
8. **The query API reads the cache by default.** `POSITION_STORE=redis` (default)
   uses the cache through the same `LatestPositionStore` interface; `postgres`
   keeps the `asset_latest_position` view. The map uses the API only for the
   fallback now.

## Consequences

- Measured on the dev stack: a fix produced to Kafka reaches two WebSocket clients
  in about 120 ms (integration test) and two headless browser windows in about
  200 ms (map smoke test, which fails above 1 s). Both run in CI.
- The cache and the database can disagree briefly: the cache may show a fix the
  writer hasn't stored yet, and a fix the writer rejected as a duplicate was never
  news to the cache. The database stays the record; the cache is the hot path.
- Redis is now part of the read path. If it is down, the gateway can't answer a
  subscribe (it closes the socket with 1011) and the map falls back to polling,
  which also fails unless the API is switched to `POSITION_STORE=postgres`.
- An empty cache (a fresh Redis) fills as fixes arrive; there is no warm-up from
  the database yet. With OpenSky's anonymous polling every few minutes that can
  leave the map sparse for one poll interval after a Redis restart.

## Update, 2026-12-29: sign-in on the live feed

A browser can't send an `Authorization` header on a WebSocket, and a token in the
URL would land in access logs. So the map sends its access token in the first
message (`{ type: "auth", token }`) and again a minute before it expires;
`getAccessToken` renews it on the way. The gateway checks it with the same verifier
as the query API (audience `majid-api`), answers `signed_in`, and holds a subscribe
sent right behind the token until the check is done. The connection logic is
bayt-al-hikma 0.18.0's `SocketAuth`, so other platforms' feeds can use it.

`LIVE_GATEWAY_AUTH` picks how strict: `off` (default without `OIDC_ISSUER`),
`optional` (default with one: tokens are taken and the gateway knows who is
watching, anonymous viewers still see positions, as the query API's reads in
`writes` mode) or `required` (no data before a good token; a connection that
hasn't signed in within 10 s, or whose token expired without a renewal, is closed
with 4401, and one without a role in `LIVE_GATEWAY_ROLES` with 4403). Pair
`required` with `QUERY_API_AUTH=all`, or the polling fallback still shows positions;
the map sends its token with each poll too. When the feed turns a viewer away the map
says "Sign in to see live positions", and signing in reconnects at once.

The query API now answers CORS preflights from `QUERY_API_CORS_ORIGINS` (methods,
`authorization`, `content-type`, `x-console-id`), before routing and sign-in, so a
map served from another origin can send tokens and changes. Same-origin setups (the
dev proxy, the map image's nginx) don't need it.

CI runs the gateway with the dev Keycloak as issuer, and the map test checks that
the feed knows the map as Dana once she signs in.

