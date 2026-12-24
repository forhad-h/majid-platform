-- The alert engine's per-asset state, so a restart keeps evaluating where it left
-- off: which geofences each asset was inside at its last fix, and its recent speeds
-- for the sudden-stop rule. Saved after a batch's alerts are stored and published,
-- before its Kafka offset is committed.
CREATE TABLE IF NOT EXISTS alert_engine_state (
  asset_key   TEXT PRIMARY KEY,
  last_ts     TIMESTAMPTZ NOT NULL,
  inside      TEXT[] NOT NULL DEFAULT '{}',
  speeds      JSONB NOT NULL DEFAULT '[]',
  stopped     BOOLEAN NOT NULL DEFAULT false,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS alert_engine_state_last_ts ON alert_engine_state (last_ts);
