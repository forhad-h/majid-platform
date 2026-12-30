# Ibn Majid build roadmap

This turns the five phases in the specification ([spec.md](spec.md), section 9) into small plans. Each plan
ends in something you can run and show. The order puts a live, end-to-end slice
first and saves the heavy items (multi-region, chaos) for the end, once there is a
working system worth making resilient.

Ibn Majid is built standalone. Where it shares a pattern with
[al-Idrisi](https://github.com/forhad-h/idrisi-platform) (PostGIS, H3, Redis, WebSocket
fan-out), it keeps the same shapes (H3 as BIGINT, the `geofences` table, migrations
as plain SQL) so the two can be aligned or merged into shared packages later.

Status key: ✅ done · 🔜 next · ⬜ planned

| # | Plan | Spec phase | Status |
|---|---|---|---|
| 00 | Monorepo scaffold and dev stack | 1 | ✅ |
| 01 | Live slice: OpenSky → Kafka → TimescaleDB, plus ingestion gateway | 1 | ✅ |
| 02 | Live map of moving assets | 2 | ✅ |
| 03 | Current-position cache and WebSocket push | 2 | ✅ |
| 04 | Geospatial query API with sub-100 ms p99 | 2 | ✅ |
| 05 | Protobuf contracts on the schema registry | 1 | ✅ |
| 06 | MQTT bridge and simulated fleet | 1 | ✅ |
| 07 | Load test to 100K events/sec | 1 | ✅ (60K/s on one 4-CPU host) |
| 08 | Retention, compression and analytics store | 2 | ✅ (archive to object storage added 2026-12-30) |
| 09 | Geofences and real-time alerts | 2 | ✅ |
| 10 | Gateway hardening: mTLS, device identity, shared idempotency | 1 | ✅ (MQTT side left) |
| 11 | Edge agent: store-and-forward with signed telemetry | 3 | ✅ (Node; Rust later) |
| 12 | CRDT sync and merge replay | 3 | ✅ |
| 13 | Exactly-once: transactional outbox and DLQ replay | 4 | ✅ |
| 14 | Observability: traces, metrics, dashboards | 5 | ✅ |
| 15 | Kubernetes and infrastructure as code | 4 | ✅ (not applied to a cloud) |
| 16 | Multi-region active-active and failover | 4 | ✅ (three regions on one machine, not a cloud) |
| 17 | Chaos scenarios | 4 | ✅ (multi-region faults on local regions; two Chaos Mesh experiments on kind) |
| 18 | Production polish: ADRs, guides, published reports | 5 | ✅ |

---

## 00 · Monorepo scaffold and dev stack ✅

**Builds:** npm workspaces (`packages/*`, `services/*`), TypeScript with `tsx`, Vitest,
a Docker Compose stack (Redpanda for the Kafka API, TimescaleDB-HA with PostGIS and
h3), a Makefile, a SQL migration runner, GitHub Actions CI.

**Demo:** `make up` brings the stack up, migrates the database and creates topics.

## 01 · Live slice ✅

**Builds:**
- `packages/contracts`: the telemetry event (v1, JSON) and topic names.
- `services/opensky-adapter`: polls OpenSky anonymously within its daily credit
  budget, maps aircraft to assets, produces to `telemetry.raw` keyed per asset.
  Can replay a saved response (`make dev-adapter-sim`) when OpenSky is out of reach.
- `services/telemetry-writer`: consumes `telemetry.raw`, upserts `assets`, inserts
  `telemetry` with the H3 cell computed on insert, sends bad messages to
  `telemetry.dlq`. Offsets commit after the database write; redelivery is a no-op
  thanks to a unique `(asset_id, ts)`.
- `services/ingest-gateway`: Fastify `POST /v1/telemetry` (single or batch),
  schema validation, `Idempotency-Key` handling, idempotent Kafka producer.

**Demo:** `make up`, then `make dev-writer` and `make dev-adapter` (or `-sim`) in two
terminals, then `make latest` shows aircraft moving.

**Not yet:** mTLS (plan 10), schema registry (05), MQTT (06), 100K EPS (07).

## 02 · Live map of moving assets ✅

**Builds:** `web/` with React 18, TypeScript, MapLibre GL and deck.gl. A small read
API (`services/query-api`, Fastify) serving `GET /v1/assets/latest?bbox=` from the
`asset_latest_position` view. The map polls every few seconds and draws aircraft
with heading.

**Demo:** open the map and watch OpenSky aircraft move over the chosen region.

**Done when:** the map shows live data from the slice with no manual steps beyond
`make up` and the `dev-*` targets.

**Delivered:** `make dev-query-api` and `make dev-web` on top of the slice. The API
takes `bbox` (antimeridian-aware), `source`, `max_age` and `limit`. The map polls
the padded viewport every 5 s, moves aircraft between polls by dead reckoning,
labels callsigns from zoom 7.5, and shows details on click. A keyless basemap
(OpenFreeMap) with an offline grid fallback. CI builds the map and runs a headless
Chromium smoke test against the replayed fixture. Decisions in
[ADR 0002](../docs/adr/0002-live-map.md).

## 03 · Current-position cache and WebSocket push ✅

**Builds:** Redis in the dev stack. A position cache keyed by asset (Redis GEO set
plus a hash of last fix), updated by a second consumer group on `telemetry.raw`.
A WebSocket gateway that pushes position deltas per viewport, using Redis pub/sub
or Streams so it scales horizontally. The map switches from polling to push.

**Demo:** two browser windows update within a second of a fix arriving.

**Delivered:** Redis 7 in the dev stack. `services/position-cache` (consumer group
`position-cache`) keeps a GEO set, a hash of the last fix and a sorted set of fix
times per asset, written by Lua so an older or redelivered fix never wins, prunes
assets after an hour, and publishes each batch of changes on a Redis channel.
`services/live-gateway` (`/v1/live`, port 8091) sends each client a snapshot of its
box and then coalesced deltas every 200 ms, with `left` for assets that drive out of
the box; gateways scale out side by side, each subscribed to the channel. The query
API reads the cache by default (`POSITION_STORE=postgres` keeps the view). The map
subscribes for its padded view, falls back to polling while the socket is down and
reconnects with backoff. Measured on the dev stack: Kafka to two browser windows in
about 0.2 s. Decisions in [ADR 0003](../docs/adr/0003-position-cache-and-push.md).

## 04 · Geospatial query API with sub-100 ms p99 ✅

**Builds:** `within radius`, `within polygon` and `H3 k-ring` queries, served from
Redis GEO for current positions and PostGIS/Timescale for history. A history
endpoint per asset with time range. A benchmark script with a seeded dataset of
100K assets.

**Demo:** "find all units within 5 km of point X" with p99 under 100 ms, reported
by the benchmark.

**Delivered:** `GET /v1/assets/near` (nearest first, with distances),
`POST /v1/assets/within` (GeoJSON polygon, antimeridian-aware) and
`GET /v1/assets/h3` (cell and k) on the Redis cache, each answering from
TimescaleDB with `from`/`to`; `GET /v1/assets/:asset/history` for one asset's track.
The position cache now warms from the database after a Redis restart.
`make bench-geo` seeds 100K assets and 1.2M history rows: the 5 km query's p99 is
about 20 ms with 8 clients, every query under 80 ms; CI fails above 100 ms. Geometry,
H3, OpenSky and the event contract now come from the shared package bayt-al-hikma.
Decisions in [ADR 0004](../docs/adr/0004-geospatial-queries.md).

## 05 · Protobuf contracts on the schema registry ✅

**Builds:** `telemetry.proto` (v2) in `packages/contracts`, registered in Redpanda's
schema registry with backward compatibility. Producers write Protobuf; the writer
reads v1 JSON and v2 Protobuf during migration.

**Demo:** a breaking schema change is rejected by the registry in CI.

**Delivered:** the v2 schema lives in the shared package (bayt-al-hikma 0.2.0,
`spec/position-event.v2.proto`), with the codec and a schema registry client, so the
other platforms read the same contract. Ibn Majid registers it as
`telemetry.raw-value` with BACKWARD compatibility (`make schema`, and every producer
at startup). The OpenSky adapter and the gateway produce framed Protobuf
(`TELEMETRY_ENCODING=json` switches back); the writer and the position cache read
both. `tests/integration/schema-registry.test.ts` shows the registry rejecting a
type change and a renamed message, and accepting an added optional field.
See [ADR 0005](../docs/adr/0005-protobuf-contracts.md).

## 06 · MQTT bridge and simulated fleet ✅

**Builds:** EMQX in the dev stack, a bridge from `fleet/+/telemetry` to Kafka, and a
simulator that drives N vehicles along road-like paths over MQTT.

**Demo:** 1,000 simulated vans appear on the map next to aircraft.

**Delivered:** EMQX 5.8 in the dev stack (`make up`); `services/mqtt-bridge` reads
`fleet/<vehicle-id>/telemetry` through a shared subscription, takes the vehicle id
from the topic, validates each fix, and batches them to `telemetry.raw` as v2
Protobuf (bad ones to `telemetry.dlq`); `services/fleet-sim` drives N vans around a
rotated street grid in Zurich, publishing once a second over QoS 1
(`make dev-mqtt-bridge`, `make dev-fleet-sim`). CI runs 1,000 vans and checks they
all reach the query API and the map (`npm run fleet:check`, screenshot
`fleet.png`). See [ADR 0006](../docs/adr/0006-mqtt-fleet.md).

## 07 · Load test to 100K events/sec ✅

**Builds:** k6 scenarios against the gateway and a direct Kafka producer benchmark,
partition and batch tuning, writer parallelism (more partitions, COPY-based inserts
if needed). A short report in `docs/load-tests/`.

**Demo:** a reproducible run showing sustained 100K events/sec into TimescaleDB, with
consumer lag and p99 latency.

**Delivered:** `tests/load/ingest.ts` (real writers in their own group, producers
straight to Kafka, store rate, lag and produce-to-insert latency; `make load-ingest`)
and `tests/load/gateway.k6.js` (`make load-gateway`), both run in CI with a 10K/s
floor. Measured on one 4-CPU machine running everything: about **60,000 events/s**
stored (2 writers), 35,500 events/s through one gateway process. 100K/s was not
reached there; the machine's CPUs were the limit, and the report says what to try
next. A GitHub-hosted runner, with the rest of the stack running, stored 27,700
events/s. See [the baseline](../docs/load-tests/2026-12-23-baseline.md).

## 08 · Retention, compression and analytics store ✅

**Builds:** TimescaleDB compression and a 7-day retention policy on `telemetry`,
continuous aggregates (per-asset per-minute), ClickHouse fed from Kafka for
analytical queries, S3/MinIO archive for older data.

**Demo:** a dashboard query over 30 days returns from ClickHouse in under a second.

**Delivered:** `telemetry` compressed after 1 day (per asset, newest first) and
dropped after 7; `telemetry_1m`, a per-asset per-minute continuous aggregate kept 90
days; ClickHouse in the dev stack, filled from `telemetry.raw` by
`services/analytics-sink`, with daily and hourly rollups; `GET /v1/analytics/daily`
and `/v1/analytics/hourly`. On 50M fixes over 30 days (one 4-CPU machine) the daily
dashboard answers in about 35 ms and the hourly one in about 0.5 s; CI checks both
stay under a second on 30M (`npm run bench:analytics`). Since 2026-12-30
`npm run analytics:archive` copies days older than 30 to object storage as Parquet,
one file per day and source; ClickHouse still keeps 400 days. See
[ADR 0008](../docs/adr/0008-retention-and-analytics.md).

## 09 · Geofences and real-time alerts ✅

**Builds:** geofence CRUD, a stream processor (a TypeScript consumer first; Flink
when load needs it) evaluating H3-indexed geofences on each fix, enter/exit and
sudden-stop rules, the `alerts` topic and table, alerts on the map.

**Demo:** draw a polygon; an alert fires when an aircraft enters it.

**Delivered:** geofence CRUD in the query API (`/v1/geofences`, stored in PostGIS with
the H3 covering from bayt-al-hikma's shared evaluator), `services/alert-engine` (its
own consumer group on `telemetry.raw`: enter, exit and sudden-stop rules, alerts
stored once each in `alerts` and published to the `alerts` topic, geofence changes
picked up within 2 s), `GET /v1/alerts`, and on the map: geofence outlines, a draw
tool and a recent-alerts panel. CI draws a geofence in the browser and waits for the
simulated vans' enter alerts on the map (`npm run geofence:check`, `geofence.png`).
See [ADR 0007](../docs/adr/0007-geofences-and-alerts.md). Plan 08 comes next.

## 10 · Gateway hardening ✅

**Builds:** mTLS at the gateway with per-device certificates, a device registry,
Redis-backed idempotency so any replica answers a retry, request rate limits.

**Demo:** a device without a valid certificate is refused; a retry to a different
replica gets the original answer.

**Delivered:** `GATEWAY_TLS=mtls` serves HTTPS that requires a client certificate from
the device CA (`scripts/dev-pki.sh`, `make pki`); a `devices` table (`npm run
devices -- add|revoke|list`) maps a certificate's common name to the asset it may
report for, with an optional fingerprint pin and its own rate; fixes are filed under
the device's registered identity and a fix for another asset is refused. Idempotency
moved to Redis with an atomic claim, so a retry to any replica gets the first answer
(or waits for it); requests per second are limited per device across replicas. An
integration test runs two replicas and covers each case. Device identity for MQTT
(EMQX certificates and topic ACLs) is still to do. See
[ADR 0009](../docs/adr/0009-gateway-hardening.md).

## 11 · Edge agent: store-and-forward with signed telemetry ✅

**Builds:** an edge agent simulator (Node, later Rust) with a local durable buffer
(72 hours), Ed25519 signing per device, batched upload on reconnect, signature
verification in the gateway.

**Demo:** cut the network for 10 minutes; on reconnect the backlog lands in order and
every fix verifies.

**Delivered:** `services/edge-agent` (Node): records a fix a second from a simulated
vehicle, signs it with the device's Ed25519 key (`bayt-al-hikma/signing`, new in
0.7.0) and stores it in an SQLite buffer (synchronous WAL, 72 hours) before
anything else; an uploader sends the backlog oldest first in batches over mTLS, with
the sequence range as Idempotency-Key, and forgets a batch only once the gateway has
it. Devices registered with a public key (`npm run devices -- add <id> --public-key
...`; `scripts/dev-pki.sh device` makes the key) must sign every fix, and the gateway
refuses the whole request if one doesn't verify. The integration test cuts the
network for 10 minutes of fixes and checks all 600 land on Kafka in order, verify,
and are stored once with their signatures. Plan 12 comes after plan 13 here, since
exactly-once delivery is core and CRDT sync is not. See
[ADR 0010](../docs/adr/0010-edge-agent.md).

## 12 · CRDT sync and merge replay

**Builds:** Automerge documents for edge-side asset state, Lamport timestamps,
`edge_sync_log`, conflict resolution on reconnect, a replay tool that shows two
divergent edges converge.

**Demo:** the replay tool prints the same final state regardless of merge order.

**Delivered:** each asset's edge state (status, driver, odometer, cargo, notes) is an
Automerge document. The edge agent keeps its copy in SQLite, changes it offline (it
marks the van moving or stopped) and syncs it through the gateway
(`/v1/edge/sync`); a dispatch console syncs the same way through the query API.
Lamport times label each sync in `edge_sync_log`; concurrent writes to one field
keep one deterministic winner and are reported as conflicts, list items from both
sides are kept. `npm run edge-replay` shows two divergent edges converge in both
orders, and `--asset KEY` replays a stored asset's log against its state. The sync
helpers are shared as `bayt-al-hikma/crdt` (0.10.0). See
[ADR 0012](../docs/adr/0012-edge-state-sync.md).

## 13 · Exactly-once: transactional outbox and DLQ replay

**Builds:** an outbox table and relay for state changes that must reach Kafka
exactly once, a DLQ inspector and replay command, poison-message handling in the
writer.

**Demo:** kill the relay mid-batch; no event is lost or duplicated.

**Delivered:** geofence and device changes write a `state.changes` event to an
`outbox` table in the same transaction. `services/outbox-relay` moves the rows to
Kafka with a transactional producer and a commit marker on `outbox.relay-state`, so a
restart after a crash neither loses nor resends a batch; the relay loop is shared as
`bayt-al-hikma/outbox` (0.8.0). The writer sends fixes the database rejects to the DLQ
with a `db:` error instead of retrying the batch forever, and `npm run dlq -- list |
replay` reads and replays the DLQ. The integration test kills the relay after a
commit and inside an open transaction and checks 300 events arrive once each, in
order. See [ADR 0011](../docs/adr/0011-exactly-once-outbox.md).

## 14 · Observability

**Builds:** OpenTelemetry traces across gateway, Kafka and writer, Prometheus
metrics (throughput, lag, latency, errors), Grafana dashboards, Loki for logs. Can
reuse al-Idrisi's observability setup if it lands first.

**Demo:** one trace from an HTTP request to the database row.

**Delivered:** on the shared stack instead of a new one: the OpenTelemetry
Collector and OpenObserve from al-Idrisi Plan 07, now shipped in bayt-al-hikma
(`infra/observability/`, 0.11.0) and included by `make obs-up`, with the SDK
helpers from `bayt-al-hikma/telemetry`. The gateway's request and Kafka publish
spans travel in message headers to the writer's store span, so one trace runs
from the HTTP request to the row; services report throughput, outcomes, batch
time, consumer lag and request duration; TimescaleDB, Redis and Redpanda forward
their logs. `npm run obs:smoke` checks all of it in OpenObserve. `make
obs-dashboards` imports the overview dashboard (`infra/observability/dashboards`),
built on al-Idrisi's layout with the importer now shared in bayt-al-hikma 0.12.0.
App logs are left. See [ADR 0013](../docs/adr/0013-observability.md).

## 15 · Kubernetes and infrastructure as code

**Builds:** container images, Helm charts, Kustomize overlays, Terraform for a cloud
environment, ArgoCD for GitOps, Vault for secrets.

**Demo:** `helm install` brings up the platform on a local kind cluster.

**Delivered:** one image for every service and one for the map; a Helm chart
(`deploy/helm/majid`) with a setup job, services that wait for it, in-cluster dev
data stores and an optional Vault Agent mode; Kustomize overlays for dev and prod;
Terraform for AWS (VPC, EKS, MSK, ElastiCache); Argo CD apps. `make kind-demo` (and
CI) runs `helm install` on kind and sends one fix from the gateway to the query API
and the map. Terraform is validated, not applied. See
[ADR 0014](../docs/adr/0014-kubernetes.md).

## 16 · Multi-region active-active and failover

**Builds:** three regional stacks, MirrorMaker 2 (or Redpanda's equivalent) for
cross-region topics, health-checked failover with RTO under 60 seconds.

**Demo:** stop a region; clients fail over and keep reporting within 60 seconds.

## 17 · Chaos scenarios

**Builds:** Chaos Mesh experiments for broker partition, region failover and network
partition, with pass/fail checks on data loss and recovery time.

**Demo:** the chaos suite runs green and its report is published.

## 18 · Production polish

**Builds:** ADRs for the major choices, a production deployment guide, published load
and chaos reports, a cleaned-up README.
