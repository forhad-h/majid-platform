-- Plan 13: transactional outbox. A state change and its event are written in one
-- transaction; the outbox relay moves rows to Kafka exactly once (see ADR 0011).
CREATE TABLE outbox (
  id           BIGSERIAL PRIMARY KEY,
  topic        TEXT NOT NULL,
  msg_key      TEXT,
  payload      TEXT NOT NULL,
  headers      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);
CREATE INDEX outbox_unpublished ON outbox (id) WHERE published_at IS NULL;
