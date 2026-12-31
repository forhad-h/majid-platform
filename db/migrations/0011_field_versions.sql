-- Multi-region (ADR 0016, update of 2026-12-31): geofence changes merge field by
-- field. Each record keeps the version of the last change to each field
-- (`{"name": {"at": ..., "origin": ...}, "rules.dwell_minutes": ...}`), so a
-- rename made in one region and a switch-off made in another at the same time
-- both survive. changed_at/origin stay the record's newest version (a delete's,
-- for a tombstone). Records whose changes don't name fields (devices) leave it empty.
ALTER TABLE entity_versions ADD COLUMN field_versions JSONB NOT NULL DEFAULT '{}'::jsonb;
