-- Plan 09: geofences with their H3 covering and rules, and alerts as the stream
-- processor writes them.

ALTER TABLE geofences
  ADD COLUMN covering_resolution SMALLINT,
  ADD COLUMN covering_cells BIGINT[] NOT NULL DEFAULT '{}',
  -- Which crossings raise an alert: {"enter": true, "exit": true}.
  ADD COLUMN rules JSONB NOT NULL DEFAULT '{"enter": true, "exit": true}',
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

COMMENT ON COLUMN geofences.covering_cells IS
  'H3 cells (BIGINT) covering the polygon at covering_resolution, from bayt-al-hikma coveringFor; the alert engine indexes these.';

ALTER TABLE alerts
  -- geofence_enter, geofence_exit or sudden_stop.
  ADD COLUMN kind TEXT,
  -- source:external_id, known even before the writer has created the asset row.
  ADD COLUMN asset_key TEXT,
  -- Time of the fix that raised the alert.
  ADD COLUMN event_ts TIMESTAMPTZ,
  ADD COLUMN lat DOUBLE PRECISION,
  ADD COLUMN lon DOUBLE PRECISION;

-- A redelivered fix raises the same alert again; this keeps one row.
CREATE UNIQUE INDEX alerts_once ON alerts
  (asset_key, kind, COALESCE(geofence_id, '00000000-0000-0000-0000-000000000000'::uuid), event_ts);
CREATE INDEX alerts_triggered_at ON alerts (triggered_at DESC);
CREATE INDEX alerts_geofence ON alerts (geofence_id, triggered_at DESC);
