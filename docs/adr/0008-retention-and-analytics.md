# ADR 0008: Retention, compression and the analytics store

Date: 2026-12-23 · Status: accepted

## Context

Plan 08: keep TimescaleDB small and fast for the live and recent views (current
positions, tracks, area history), and answer dashboard questions over weeks and
months somewhere built for them.

## Decisions

1. **Raw fixes live 7 days in TimescaleDB, compressed after 1.** Compression
   segments by `asset_id` and orders by `ts DESC`, the shape of a track query. The
   writer keeps working on compressed chunks: a late fix is stored, a redelivered
   one is still skipped by the unique `(asset_id, ts)` (TimescaleDB 2.32 checks
   it there). Plan 04's history endpoints allow up to 7 days for areas and 31 for a
   track; beyond 7 days a track now comes back empty, and longer views read the
   rollup or ClickHouse.
2. **A per-minute rollup per asset, 90 days.** `telemetry_1m` is a continuous
   aggregate (fixes, average and top speed, last position and H3 cell) refreshed
   every minute over the last 3 hours, and real-time, so the newest minute is
   included.
3. **ClickHouse for analytics, fed by a small consumer.** `services/analytics-sink`
   is a consumer group of its own on `telemetry.raw` that decodes both encodings
   (plan 05) and inserts each Kafka batch into ClickHouse over HTTP, committing
   after the insert. ClickHouse's own Kafka engine was the other choice; it would
   need the registry framing stripped and couldn't read the v1 JSON still on the
   topic. The `telemetry` table is a `ReplacingMergeTree` on (source, asset, ts),
   so a batch inserted twice after a crash merges to one row (exact counts use
   `FINAL`), and keeps 400 days.
4. **Dashboards read rollups.** Materialized views fill `telemetry_daily` and
   `telemetry_hourly` (fixes, distinct assets, average and top speed) on insert.
   The rollups count a redelivered batch twice until it is recomputed; the raw table
   doesn't. On 50M fixes over 30 days the daily dashboard takes about 35 ms and the
   hourly one about 0.5 s; the same hourly view from the raw table takes about
   0.9 s.
5. **Archive later.** The S3/MinIO archive of older data is not built: with 400 days
   in ClickHouse nothing is lost yet, and the archive is easier to shape once the
   retention needs of the other platforms are known.

## Consequences

- `make up` starts ClickHouse and creates its tables; the query API answers 503 on
  the analytics endpoints when ClickHouse is down, and everything else keeps working.
- Compressed chunks drop the GIST and H3 indexes' benefit for area history older
  than a day; such queries scan the compressed segments instead.

## Update, 2026-12-29: each fix counted once in the rollups

The rollups are filled by materialized views on every insert, so a fix inserted
twice was counted twice: a batch redelivered after a crash, or a fix two regions
accepted during a failover (both copies are mirrored to every region and reach the
sink on two topics). The raw table merged the copies; the rollups didn't.

The sink now asks ClickHouse which fixes of a batch it already holds (the batch's
assets over its time span, which the raw table's sort key makes cheap), drops those
and any repeats inside the batch, and inserts the rest. Lookup and insert run one
batch at a time, so two copies in concurrent batches can't both pass; the sink stays
one replica per region for the same reason. `sink.stats.duplicates` counts what was
dropped.

Two other ways were weighed. Insert deduplication tokens only drop identical blocks,
and the two copies arrive in different batches. Counting with an exact distinct
state per day would hold every fix key in the rollup, which defeats it.

For days counted before this change, `npm run analytics:rebuild -- --from
YYYY-MM-DD [--to YYYY-MM-DD] [--source NAME]` recomputes the daily and hourly rollups
from `telemetry FINAL`. `--to` is exclusive and defaults to today, so only closed
days are rebuilt: a fix inserted for a day while it is rebuilt could be counted twice
or missed. The integration test sends 30 fixes, sends them again (the rollups still
say 30), inserts them a third time past the sink (60), and rebuilds (30).

