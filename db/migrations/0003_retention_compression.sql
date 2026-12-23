-- Plan 08: keep `telemetry` small and fast. Raw fixes are compressed after a day and
-- dropped after 7; a per-asset, per-minute rollup keeps 90 days for longer views,
-- and ClickHouse (fed from Kafka by services/analytics-sink) keeps the full history
-- for analytics.

-- Compressed chunks are stored per asset, newest first: the shape of a track query.
ALTER TABLE telemetry SET (
  timescaledb.compress,
  timescaledb.compress_segmentby = 'asset_id',
  timescaledb.compress_orderby = 'ts DESC'
);
SELECT add_compression_policy('telemetry', compress_after => INTERVAL '1 day');
SELECT add_retention_policy('telemetry', drop_after => INTERVAL '7 days');

-- One row per asset per minute with a fix: how many fixes, speeds, and where it was
-- at the end of the minute.
CREATE MATERIALIZED VIEW telemetry_1m
WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT
  asset_id,
  time_bucket(INTERVAL '1 minute', ts) AS bucket,
  count(*) AS fixes,
  avg(speed_mps) AS avg_speed_mps,
  max(speed_mps) AS max_speed_mps,
  last(geom, ts) AS last_geom,
  last(h3_cell, ts) AS last_h3_cell,
  max(ts) AS last_ts
FROM telemetry
GROUP BY asset_id, bucket
WITH NO DATA;

SELECT add_continuous_aggregate_policy('telemetry_1m',
  start_offset => INTERVAL '3 hours',
  end_offset => INTERVAL '1 minute',
  schedule_interval => INTERVAL '1 minute');
SELECT add_retention_policy('telemetry_1m', drop_after => INTERVAL '90 days');

CREATE INDEX telemetry_1m_asset ON telemetry_1m (asset_id, bucket DESC);
