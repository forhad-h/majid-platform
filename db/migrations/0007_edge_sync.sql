-- Plan 12: edge-side asset state as Automerge documents, merged on the server.
CREATE TABLE asset_state (
  asset_key  TEXT PRIMARY KEY,            -- source:external_id
  doc        BYTEA NOT NULL,              -- Automerge save()
  heads      TEXT[] NOT NULL,
  lamport    BIGINT NOT NULL DEFAULT 0,   -- highest Lamport time seen for this asset
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- edge_sync_log comes from the core schema (0001); this fills it in for Automerge.
-- One row per sync that brought new changes. crdt_op holds
-- {changes: [base64 Automerge changes], heads_before, heads_after, conflicts}.
-- asset_id is set once the asset exists (its first fix), so asset_key is kept too.
-- seq gives arrival order, which the UUID id does not. A device's Lamport time is
-- no longer unique: a retried sync carries the same time as the lost one.
ALTER TABLE edge_sync_log
  ADD COLUMN seq BIGSERIAL,
  ADD COLUMN asset_key TEXT,
  DROP CONSTRAINT edge_sync_log_edge_device_id_lamport_ts_key;
CREATE INDEX edge_sync_log_asset ON edge_sync_log (asset_key, seq);
