# ADR 0007: Geofences and real-time alerts

Date: 2026-12-23 · Status: accepted

## Context

Plan 09: geofence CRUD, a stream processor that evaluates every fix against the
geofences with enter, exit and sudden-stop rules, the `alerts` topic and table, and
alerts on the map. al-Idrisi built a geofence evaluator first (its plan 11), and it
now lives in the shared package as `bayt-al-hikma/geofence` (0.3.0): an H3
prefilter over each geofence's covering plus an exact point-in-polygon test.

## Decisions

1. **The shared evaluator, not a new one.** Ibn Majid stores each polygon in
   PostGIS with its covering (`covering_resolution`, `covering_cells BIGINT[]`,
   from `coveringFor`) and builds a `GeofenceIndex` from those rows. Geofences may
   cross the antimeridian since 2026-12-29 (see the update below); everything else from plan 04's
   GeoJSON polygon parsing applies.
2. **A TypeScript consumer, not Flink.** `services/alert-engine` is a consumer
   group of its own on `telemetry.raw`, like the writer and the position cache.
   Per-asset state (the geofences it is inside, recent speeds) lives in memory; Kafka
   keeps an asset's fixes in order on one partition, so state is per partition and
   older fixes are ignored. The roadmap's switch to Flink waits until one process
   can't keep up.
3. **Rules.**
   - Enter and exit: an alert when the set of geofences holding an asset changes
     between two consecutive fixes, per the geofence's `rules` (`{"enter": true,
     "exit": true}` by default). The first fix seen for an asset only sets state, so
     a restart or a rebalance doesn't raise alerts for assets already inside.
   - Sudden stop: at least 10 m/s, then at most 1 m/s within 10 s (settings
     `ALERT_SUDDEN_STOP_*`), once per stop.
   - A deleted or deactivated geofence drops out of the state without exit alerts.
4. **Alerts once each, then the offset.** For each batch the engine stores its
   alerts (`ON CONFLICT DO NOTHING` on asset, kind, geofence and fix time), publishes
   them to `alerts` keyed by asset, and only then commits the offset. A crash
   re-evaluates the batch and raises the same alerts, which the table stores once;
   the topic may carry a duplicate, with the same `alert_id`. `asset_key` is stored
   with the alert, because the engine reads Kafka ahead of the writer and the asset
   row may not exist yet.
5. **Geofence changes by polling.** The engine checks a version (count and latest
   `updated_at`) every 2 seconds and rebuilds the index when it changes, so a fence
   drawn on the map is live within about 2 seconds without another moving part.
6. **On the map: polling.** The map loads geofences every 10 s and the latest
   alerts every 3 s from the query API. Pushing alerts over the live gateway's
   WebSocket is a later step; polling was enough for the demo and keeps the gateway
   about positions only.

## Results

Locally, with 1,000 simulated vans: a square drawn with the map's tool around Zurich
raised 1,000 enter alerts (one per van) within about 2 seconds, each stored once,
and the alerts panel showed them.

## Consequences

- Alert state was lost on restart (see 3); since the update below it survives.
  Dwell-time rules ("inside for more than 10 minutes") can now build on it.

## Update, 2026-12-24: state survives restarts

The alert engine saves each asset's state (geofences inside, recent speeds, whether
it has stopped) to `alert_engine_state` (migration 0009) after a batch's alerts are
stored and published, and before its offset is committed. On start and after every
rebalance it loads the saved state, keeping any newer state it already holds and
dropping geofences no longer active. A crash before the save re-evaluates the batch
(the same alert ids, stored once); after it, the fixes are older than the saved
state and change nothing. An asset that left a geofence while the engine was down
now raises its exit alert on its first fix after the restart, and a sudden stop
across a restart is caught. Assets not seen for 7 days are forgotten at start.
`ALERT_KEEP_STATE=false` goes back to memory only.
- Large polygons coarsen their covering (up to 10,000 cells), which keeps the index
  small; the exact test keeps results right.

## Update, 2026-12-29: geofences across the antimeridian

A geofence may now cross the antimeridian. Its polygon is stored in -180..180 with
each edge read the short way round (179° to -179° is 2° wide, not 358°), as H3's
`polygonToCells` reads it. bayt-al-hikma 0.17.0 makes the shared check agree:
point-in-polygon and coverings work in 0..360 for such a polygon
(`polygonCrossesAntimeridian`, `unwrapPolygon`, `normalizePolygon`). The API takes
the polygon in -180..180 and stores it as given. The map folds the longitudes it
reports on its world copies back into -180..180 when drawing, and draws a crossing
fence in 0..360 so it doesn't span the world. The PostGIS column keeps the
coordinates as given; nothing queries it spatially (the alert engine works from the
H3 covering), so its planar reading doesn't matter. Tests: a ship entering from the
west at -179.5° and leaving east of 179° raises one enter and one exit alert.
