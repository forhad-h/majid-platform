-- Ibn Majid core schema (README section 8).
--
-- Differences from the README sketch, on purpose:
--   * telemetry.asset_id is NOT NULL: a fix without an asset can't be queried.
--   * telemetry has a UNIQUE (asset_id, ts) index instead of a plain one. The writer
--     consumes Kafka at-least-once; the unique key turns redelivery into a no-op
--     (ON CONFLICT DO NOTHING), so each fix is stored once.
--   * telemetry.h3_cell holds the H3 index at the resolution in COMMENT below,
--     computed by the writer on insert.

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS timescaledb;

-- Assets (the things being tracked)
CREATE TABLE assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id TEXT NOT NULL,             -- IMEI, vehicle plate, callsign, ICAO24
  source TEXT NOT NULL,                  -- 'opensky', 'fleet-mqtt', 'sim'
  asset_type TEXT NOT NULL,              -- 'vehicle', 'aircraft', 'vessel', 'person', 'other'
  callsign TEXT,
  metadata JSONB NOT NULL DEFAULT '{}',
  classification TEXT NOT NULL DEFAULT 'UNCLASS',
  enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  retired_at TIMESTAMPTZ,
  UNIQUE (source, external_id),
  CONSTRAINT assets_asset_type_check
    CHECK (asset_type IN ('vehicle', 'aircraft', 'vessel', 'person', 'other'))
);

-- Telemetry (time-series hypertable)
CREATE TABLE telemetry (
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  ts TIMESTAMPTZ NOT NULL,
  geom GEOMETRY(Point, 4326) NOT NULL,
  speed_mps REAL,
  heading_deg REAL,
  altitude_m REAL,
  accuracy_m REAL,
  battery_pct REAL,
  source TEXT NOT NULL,                  -- ingestion source channel
  h3_cell BIGINT,                        -- pre-computed H3 cell
  signature TEXT,                        -- cryptographic signature from edge
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
SELECT create_hypertable('telemetry', 'ts', chunk_time_interval => INTERVAL '1 day');

COMMENT ON COLUMN telemetry.h3_cell IS
  'H3 index (BIGINT form) at resolution 8 by default; set by the writer (H3_RESOLUTION).';

CREATE UNIQUE INDEX telemetry_asset_ts ON telemetry (asset_id, ts DESC);
CREATE INDEX telemetry_geom_gist ON telemetry USING GIST (geom);
CREATE INDEX telemetry_h3 ON telemetry (h3_cell, ts DESC);

-- Geofences (same schema as al-Idrisi)
CREATE TABLE geofences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  description TEXT,
  geom GEOMETRY(Polygon, 4326) NOT NULL,
  classification TEXT NOT NULL DEFAULT 'UNCLASS',
  active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX geofences_geom_gist ON geofences USING GIST (geom);

-- Edge sync log (CRDT operations)
CREATE TABLE edge_sync_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id UUID REFERENCES assets(id),
  edge_device_id TEXT NOT NULL,
  crdt_op JSONB NOT NULL,                -- serialized CRDT operation
  lamport_ts BIGINT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (edge_device_id, lamport_ts)
);

-- Alerts (rule firings)
CREATE TABLE alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id UUID,
  asset_id UUID REFERENCES assets(id),
  geofence_id UUID REFERENCES geofences(id),
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  context JSONB,
  triggered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acknowledged_at TIMESTAMPTZ,
  acknowledged_by UUID
);

-- Latest known position per asset. Phase 2 replaces this with a Redis GEO cache;
-- until then it backs the first map and the demo queries.
CREATE VIEW asset_latest_position AS
SELECT DISTINCT ON (t.asset_id)
  a.id AS asset_id, a.source, a.external_id, a.asset_type, a.callsign,
  t.ts, t.geom, t.speed_mps, t.heading_deg, t.altitude_m, t.h3_cell
FROM telemetry t
JOIN assets a ON a.id = t.asset_id
WHERE t.ts > NOW() - INTERVAL '1 hour'
ORDER BY t.asset_id, t.ts DESC;
