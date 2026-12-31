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
   retention needs of the other platforms are known. (Built on 2026-12-30, see the
   update below.)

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

## Update, 2026-12-30: archive to object storage

`npm run analytics:archive` (`make archive` against the dev stack, and a nightly
CronJob in the chart with `archive.enabled`) copies every closed day older than 30
days (`--older-than-days`, `ARCHIVE_AFTER_DAYS`) to object storage as Parquet.

- **One file per day and source**, Hive style:
  `<bucket>/telemetry/day=YYYY-MM-DD/source=<source>/fixes.parquet`, with the raw
  table's columns, each fix once (`FINAL`), ordered by asset and time. Spark, DuckDB,
  Athena or ClickHouse itself read it back with a glob
  (`SELECT ... FROM s3('<bucket>/telemetry/day=*/source=*/fixes.parquet', 'Parquet')`).
- **ClickHouse writes it.** The job only sends ClickHouse an
  `INSERT INTO FUNCTION s3(...) SELECT ...`; the rows go straight from ClickHouse
  to the store and never pass through Node. The secret in the statement is hidden
  in ClickHouse's query log. Without keys, ClickHouse uses its own credentials,
  such as an EC2 instance role.
- **Checked and recorded.** Each file is read back and counted, and
  `telemetry_archive` records the day, source, count and path. A run writes only
  days that have no file yet, or whose count in ClickHouse has changed since (late
  fixes), and overwrites that file (`s3_truncate_on_insert`), so running it again
  changes nothing.
- **Any S3 API.** MinIO no longer publishes images, so the dev stack runs RustFS (an
  S3-compatible store) as `s3` on :9000 with a `majid-archive` bucket made by
  `make up`. The same code works against MinIO or AWS S3.
- ClickHouse still keeps its own 400 days. Deleting archived days from ClickHouse
  sooner, and moving old files to a colder storage class, are left until the other
  platforms' retention needs are known. An integration test archives two old days,
  reads them back, checks that a second run writes nothing, and checks that a late
  fix sends its day out again.


## Update, 2027-01-01: the sink through a replica failover

`make terraform-clickhouse-services-check` (CI's `deploy` job) runs Terraform's
ClickHouse replica pair in containers, with a load balancer like the AWS one in
front (HTTPS `/ping` every 10 s, two failures out). The ingest gateway and the
analytics sink run on top, and the sink reaches ClickHouse as in AWS
(`https://clickhouse.<zone>:8443`). A van reports every 100 ms while replica 1 is
killed. The check fails unless every accepted fix is on replica 2 and, once replica
1 is back, on replica 1 too, and the sink never restarts. It found two faults, now
fixed:

- **The sink gave up on the batch.** A request already sent to the killed replica
  hangs until it times out, because nothing tells the client the replica is gone.
  The sink then failed the batch until its consumer stopped and the process
  restarted. Now the sink waits out ClickHouse being unavailable inside the batch:
  timeouts, network errors and 5xx answers, but not 4xx. Meanwhile it heartbeats
  so it keeps its partitions, and it commits nothing until the batch is stored.
  This reuses the writer's `retryTransient`, which gained `isTransient` and
  `heartbeatEveryMs`. The sink's requests time out after 10 s
  (`CLICKHOUSE_TIMEOUT_MS`).
- **A restarted sink could not start.** On a Replicated database, each DDL
  statement of the start-up migrations waited for every replica, including the
  dead one. Replicated migrations now wait only for the replica they run on
  (`distributed_ddl_task_timeout=0`), and a returning replica applies them from
  the database's DDL log.

In the local run the load balancer took replica 1 out after 30 s. All 590
accepted fixes were on replica 2, the migrations ran at once with replica 1 down,
replica 1 came back with every fix, and the sink did not restart.
