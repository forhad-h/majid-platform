-- Plan 08: every fix, for analytics over weeks and months. Filled from Kafka by
-- services/analytics-sink. Statements are idempotent and run in file order on every
-- `npm run analytics:migrate`.

CREATE TABLE IF NOT EXISTS telemetry
(
    ts          DateTime64(3, 'UTC'),
    source      LowCardinality(String),
    external_id String,
    asset_type  LowCardinality(String),
    callsign    Nullable(String),
    lat         Float64,
    lon         Float64,
    speed_mps   Nullable(Float32),
    heading_deg Nullable(Float32),
    altitude_m  Nullable(Float32),
    h3_cell     UInt64,
    event_id    String,
    received_at DateTime64(3, 'UTC') DEFAULT now64(3)
)
-- A redelivered fix has the same (source, external_id, ts): merges keep one.
ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(ts)
ORDER BY (source, external_id, ts)
TTL toDateTime(ts) + INTERVAL 400 DAY;

-- Per day, source and asset type: what dashboards over 30 days read.
CREATE TABLE IF NOT EXISTS telemetry_daily
(
    day        Date,
    source     LowCardinality(String),
    asset_type LowCardinality(String),
    fixes      SimpleAggregateFunction(sum, UInt64),
    assets     AggregateFunction(uniq, String),
    avg_speed  AggregateFunction(avg, Nullable(Float32)),
    max_speed  SimpleAggregateFunction(max, Nullable(Float32))
)
ENGINE = AggregatingMergeTree
ORDER BY (day, source, asset_type);

CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry_daily_mv TO telemetry_daily AS
SELECT
    toDate(ts)               AS day,
    source,
    asset_type,
    toUInt64(count())        AS fixes,
    uniqState(external_id)   AS assets,
    avgState(speed_mps)      AS avg_speed,
    max(speed_mps)           AS max_speed
FROM telemetry
GROUP BY day, source, asset_type;

-- Per hour, source and asset type, for dashboard charts over days and weeks.
CREATE TABLE IF NOT EXISTS telemetry_hourly
(
    hour       DateTime('UTC'),
    source     LowCardinality(String),
    asset_type LowCardinality(String),
    fixes      SimpleAggregateFunction(sum, UInt64),
    assets     AggregateFunction(uniq, String),
    avg_speed  AggregateFunction(avg, Nullable(Float32))
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(hour)
ORDER BY (source, hour, asset_type)
TTL hour + INTERVAL 400 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry_hourly_mv TO telemetry_hourly AS
SELECT
    toStartOfHour(ts)        AS hour,
    source,
    asset_type,
    toUInt64(count())        AS fixes,
    uniqState(external_id)   AS assets,
    avgState(speed_mps)      AS avg_speed
FROM telemetry
GROUP BY hour, source, asset_type;
