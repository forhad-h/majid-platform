-- Archive of older fixes to object storage (S3, MinIO or any S3-compatible store):
-- one Parquet file per day and source, written by `npm run analytics:archive`.
-- This table records what each file holds; a day is archived again when ClickHouse
-- holds more fixes for it than the file (late fixes).
CREATE TABLE IF NOT EXISTS telemetry_archive
(
    day         Date,
    source      LowCardinality(String),
    fixes       UInt64,
    uri         String,
    archived_at DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(archived_at)
ORDER BY (day, source);
