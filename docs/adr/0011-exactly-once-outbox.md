# ADR 0011: Exactly-once state changes through a transactional outbox

Date: 2026-12-23 · Status: accepted

## Context

Plan 13: some events must reach Kafka exactly once, with the database change they
describe: a geofence created, changed or deleted, a device registered or revoked.
Writing the row and then producing to Kafka can lose the event (a crash between the
two) or send it twice (a retry after Kafka took it but before we heard back).
Telemetry itself is different: it is already safe to redeliver, because the writer
stores each fix once on (asset, ts). What it lacked was a way to get past a fix the
database rejects, and tools to look at and replay the DLQ.

## Decisions

1. **Outbox row in the same transaction.** `PgGeofenceStore` and `PgDeviceRegistry`
   now make each change and insert its event into `outbox` in one transaction
   (`withTransaction` and `enqueueOutbox` in `@majid/db`). Events go to
   `state.changes`, keyed by entity (`geofence:<id>`, `device:<id>`), as
   `{type, entity_id, at, data}` with an `x-event-type` header. A rolled-back change
   leaves no event.
2. **Relay core in the shared package.** The relay loop and its recovery do not
   depend on Postgres or Kafka, and any platform with a database and a broker needs
   them, so they live in `bayt-al-hikma/outbox` (0.8.0). Majid supplies a Postgres
   store and a Kafka sink (`services/outbox-relay`).
3. **Kafka transaction plus a commit marker.** For each batch (lowest ids first) the
   sink opens a Kafka transaction, sends the rows and a marker naming their ids to
   `outbox.relay-state` (compacted, one partition), and commits. Then the relay marks
   the rows published in Postgres. A crash before the commit aborts the transaction
   (the next relay's start fences it), so readers never see the batch and it goes out
   again. A crash after the commit and before the database mark leaves rows that look
   unpublished; on start the relay reads the last committed marker and marks those
   rows, so they are not sent again. Readers must use `read_committed`, the kafkajs
   default.
4. **One relay at a time.** The relay takes a Postgres advisory lock before it
   starts, so a second copy waits as a standby. Its fixed transactional id also
   fences a stalled old relay that wakes up later.
5. **Poison messages go to the DLQ.** When the database rejects a writer batch for a
   reason a retry won't fix (a data or constraint error, by SQLSTATE), the writer
   writes the batch's fixes one by one and sends the ones still rejected to
   `telemetry.dlq` with a `db: …` error; the rest of the batch is stored and the
   partition moves on. Connection and lock errors still fail the batch, so it is
   retried as before. Writing this showed that a rolled-back batch could leave asset
   ids in the writer's cache that were never committed; the cache now forgets them.
6. **DLQ tools.** `npm run dlq -- list` prints each DLQ message with its error and
   where it came from; `npm run dlq -- replay --error TEXT --yes` sends matching
   messages back to `telemetry.raw`, marked `x-replayed-from`. Replay is safe to
   repeat because the writer is idempotent.

## Consequences

- Demo (`tests/integration/outbox.test.ts`): 300 events, the relay killed once right
  after a commit and once inside an open transaction, then restarted. Every event
  arrives once, in order per key. The ids are pushed across a power of ten in that
  test, which caught a text sort in the first version of the pending query.
- Consumers of `state.changes` see each change once, but the alert engine and query
  API still read geofences straight from Postgres; moving them onto the topic is
  later work.
- Recovery reads back up to 1,000 offsets of the marker topic at start, a few seconds
  at most. Old outbox rows stay in the table with `published_at` set; a cleanup job
  can come with plan 15.
