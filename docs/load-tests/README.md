# Load tests

Plan 07. Two tests, both against the dev stack (`make up`):

- **Kafka to TimescaleDB** (`make load-ingest`, `tests/load/ingest.ts`): starts real
  telemetry-writer processes in their own consumer group, produces v2 Protobuf fixes
  straight to `telemetry.raw` as fast as it can, waits until every row is stored, and
  reports produce rate, store rate, end-to-end rate, peak consumer lag and produce to
  insert latency (from `received_at - ts`). Options: `--events`, `--assets`,
  `--producers`, `--writers`, `--writer-concurrency`, `--rate` (cap), `--assert-rate`
  (fail below a floor), `--report`, `--keep` (rows are deleted afterwards otherwise).
- **Gateway** (`make dev-gateway`, then `make load-gateway`, `tests/load/gateway.k6.js`):
  k6 virtual users post batches of 100 fixes to `POST /v1/telemetry` with an
  Idempotency-Key each. Settings by environment: `VUS`, `DURATION`, `BATCH`,
  `GATEWAY_URL`.

CI runs a short version of both on every pull request and adds the tables to the job
summary, with a low floor (10,000 events/s stored) that catches a regression rather
than proving the target.

Results: [2026-12-23 baseline](2026-12-23-baseline.md).
