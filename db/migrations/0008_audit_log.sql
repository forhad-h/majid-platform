-- Device registry audit (after plan 15): a tamper-evident, append-only log of
-- who registered, changed, revoked or re-activated a device. Each row's hash is
-- sha256(prev_hash + "\n" + canonical JSON of id, ts, actor, action,
-- resource_type, resource_id, details), computed with bayt-al-hikma/audit (the
-- same chain al-Idrisi uses). Changing a row breaks its hash; removing or
-- reordering rows breaks the next row's link.
CREATE TABLE audit_log (
  seq           BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id            UUID PRIMARY KEY,
  ts            TIMESTAMPTZ NOT NULL,
  actor         TEXT NOT NULL,
  action        TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id   TEXT NOT NULL,
  details       JSONB,
  prev_hash     TEXT,
  hash          TEXT NOT NULL UNIQUE
);
CREATE INDEX audit_log_resource ON audit_log (resource_type, resource_id, seq);

-- Append-only for every role (a superuser can drop the trigger, which the chain
-- would then show).
CREATE FUNCTION audit_log_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only (% refused)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER audit_log_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();

CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();

REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC;
