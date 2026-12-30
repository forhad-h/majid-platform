-- Multi-region (ADR 0016, update of 2026-12-30): geofences and devices may change in
-- any region. Each region keeps the version of the last change it made or applied
-- to each record (`geofence:<id>`, `device:<id>`): when it was made and by which
-- region. A change copied from another region is applied only when it is newer
-- (last writer wins; a tie goes to the larger region name). A delete keeps its row
-- here as a tombstone, so a late copy of an older update can't bring it back.
CREATE TABLE entity_versions (
  entity_id  TEXT PRIMARY KEY,
  changed_at TIMESTAMPTZ NOT NULL,
  origin     TEXT NOT NULL DEFAULT '',
  deleted    BOOLEAN NOT NULL DEFAULT false
);
