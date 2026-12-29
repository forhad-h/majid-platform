<div align="center">

# Ibn Majid — Distributed Real-Time Asset Tracking & Telemetry

**100K+ events/sec. Edge-first. Sub-100ms geospatial queries.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Status: roadmap built](https://img.shields.io/badge/Status-roadmap%20built%2C%20not%20yet%20in%20a%20cloud-blueviolet)](#what-works)
[![Stack: Redpanda · TimescaleDB · H3 · CRDTs](https://img.shields.io/badge/Stack-Redpanda%20%C2%B7%20TimescaleDB%20%C2%B7%20H3%20%C2%B7%20CRDTs-0078D4)](#layout)
[![Defense + Commercial](https://img.shields.io/badge/Domain-Defense%20%2B%20Commercial-success)](design/spec.md#3-defense-use-cases)

> *"Real-time visibility for everything that moves — from armored convoys to delivery fleets."*

**Part of a 5-project intelligence-platform portfolio.** See [idrisi-platform](https://github.com/forhad-h/idrisi-platform) (sense), [haytham-platform](https://github.com/forhad-h/haytham-platform) (test), [nizam-platform](https://github.com/forhad-h/nizam-platform) (decide), and [ibn-sina-platform](https://github.com/forhad-h/ibn-sina-platform) (reason).

</div>

---

## Elevator Pitch

Ibn Majid is a **production-grade, geospatial-first telemetry platform** for tracking any mobile asset — fleets, vessels, aircraft, personnel, convoys — at 100K+ events per second. Edge devices buffer and sign telemetry offline; CRDTs merge state on reconnect. Multi-region active-active with <60s failover and exactly-once semantics.

This is the literal architecture of **Uber Movement, DoorDash Drive, BlueDot, and military Blue Force Tracking (BFT)** systems — built as an open, modern platform.

**Dual-use**: Blue Force Tracking (defense) + commercial fleet management, last-mile delivery, maritime shipping, construction equipment, and humanitarian logistics.

---

## What works

Every plan in the [build roadmap](design/build-roadmap.md) is built and tested in
CI, with the gaps the roadmap notes. It has not run in a cloud yet: that needs an AWS account and an image
registry ([deployment guide](docs/deployment-guide.md)). Measured so far:

- **Ingestion:** an mTLS gateway for registered devices (signed fixes, idempotency
  keys, 50 requests/s per device), an MQTT bridge for a 1,000-van simulated fleet
  (vehicles sign in to EMQX with device certificates, each only on its own topic),
  and an OpenSky adapter, all into Redpanda as Protobuf on a schema registry.
  About 60,000 events/s stored on one 4-CPU machine, short of the 100,000 target
  ([load test](docs/load-tests/2026-12-23-baseline.md)).
- **Storage:** TimescaleDB with PostGIS and H3, compressed after a day, raw kept 7
  days and per-minute summaries 90; ClickHouse keeps every fix for 400 days.
  Exactly-once state changes through a transactional outbox.
- **Queries and the map:** radius, polygon, H3 and history queries (5 km over 100K
  assets, p99 about 20 ms, [benchmark](docs/benchmarks/04-geo-queries.md)), a Redis
  current-position cache, and a live map (React, MapLibre, deck.gl) updated over
  WebSocket in about 0.2 s.
- **Alerts:** geofences drawn on the map and a sudden-stop rule, raised in real time.
- **Edge:** an agent that keeps recording offline and uploads its signed backlog
  in order, and asset state as Automerge documents that merge on reconnect.
- **Operations:** OpenTelemetry traces, metrics and logs on a shared Collector and
  OpenObserve with an overview dashboard and five alert rules; a tamper-evident audit log of device,
  geofence, alert and dispatcher changes, with signed-in names (dispatchers sign in on the map to draw geofences, acknowledge alerts and edit a vehicle's dispatch state; OIDC tokens on the query API); a Helm chart with network policies (inbound and outbound),
  Kustomize overlays, Terraform for AWS (validated, not applied) and Argo CD.
- **Regions and chaos:** three regions, active-active, with MirrorMaker 2 copying
  telemetry between them; edge agents fail over in under a second when their
  region dies, and no fix is lost. A chaos suite (frozen broker, lost region,
  network partition, crashes) and Chaos Mesh experiments pass with no loss
  ([chaos report](docs/chaos-reports/2026-12-24.md)).

How each part was decided is in the [ADRs](docs/README.md#decisions-adrs). Shared
code with the other four platforms lives in
[bayt-al-hikma](https://github.com/forhad-h/bayt-al-hikma).

## Quick start

Needs Docker and Node 22.

```bash
npm ci
make up                 # Redpanda, TimescaleDB, Redis, EMQX, ClickHouse; migrations, topics, schema
make dev-writer         # terminal 1: Kafka -> TimescaleDB
make dev-position-cache # terminal 2: Kafka -> Redis position cache
make dev-adapter-sim    # terminal 3: replayed aircraft every 10 s (make dev-adapter for live OpenSky)
make dev-query-api      # terminal 4: read API on :8090
make dev-live-gateway   # terminal 5: WebSocket push on :8091
make dev-web            # terminal 6: the live map on http://localhost:5173
```

Send a fix through the gateway (`make dev-gateway`, port 8080, plain HTTP in dev):

```bash
curl -X POST localhost:8080/v1/telemetry \
  -H 'content-type: application/json' -H 'idempotency-key: van-7-0001' \
  -d '{"source":"fleet-http","external_id":"van-7","asset_type":"vehicle",
       "ts":"2026-12-18T16:10:00Z","lat":23.78,"lon":90.40,"speed_mps":12}'
```

Ask where things are (port 8090):

```bash
curl 'localhost:8090/v1/assets/near?lon=8.55&lat=47.45&radius_m=5000'          # now, nearest first
curl 'localhost:8090/v1/assets/h3?cell=871f8eda6ffffff&k=2'                    # an H3 k-ring
curl -X POST localhost:8090/v1/assets/within -H 'content-type: application/json' \
  -d '{"polygon":{"type":"Polygon","coordinates":[[[8,47],[9,47],[9,48],[8,48],[8,47]]]}}'
curl 'localhost:8090/v1/assets/opensky-sim:5ab001/history'                     # one track, last hour
```

More to run (`make help` lists everything):

| Command | What it shows |
| --- | --- |
| `make dev-mqtt-bridge dev-fleet-sim` | 1,000 simulated vans over MQTT on the map (start the bridge first: EMQX asks it who may connect) |
| `make dev-alert-engine` | geofence and sudden-stop alerts |
| `make pki`, then `make dev-edge-agent` | a signed edge agent through the mTLS gateway (register the device first) |
| `make obs-up obs-dashboards obs-alerts` | traces, metrics and logs in OpenObserve on :5080, with alerts (`make obs-alerts-listen` prints them) |
| `make auth-up` | a dev Keycloak on :8180 for sign-in on the map and the query API (set the `OIDC_*` lines in `.env`) |
| `make kind-up kind-demo` | `helm install` on kind, one fix through gateway and query API |
| `make regions-up regions-demo` | kill a region under load; failover, nothing lost |
| `make regions-up chaos` | the chaos suite and its report |
| `make test test-integration` | unit and integration tests (integration needs `make up`) |
| `make load-ingest`, `make bench-geo` | the load test and the query benchmark |

Devices are managed with `npm run devices -- add|revoke|list`; `npm run audit`
shows who changed devices, geofences, alerts and dispatcher state, and checks the
tamper-evident chain. The DLQ is managed with `npm run dlq -- list|replay`.

## Layout

```
services/ingest-gateway    HTTP and mTLS -> telemetry.raw (devices, idempotency, rate limits)
services/mqtt-bridge       MQTT fleet/+/telemetry -> telemetry.raw; answers EMQX's device sign-in
services/opensky-adapter   OpenSky -> telemetry.raw
services/telemetry-writer  telemetry.raw (and other regions' copies) -> TimescaleDB, DLQ
services/position-cache    telemetry -> Redis GEO cache, publishes each change
services/query-api         latest, near, within, H3, history, geofences, analytics
services/live-gateway      WebSocket push of position changes per viewport (sign-in: LIVE_GATEWAY_AUTH)
services/alert-engine      geofence and sudden-stop alerts
services/analytics-sink    telemetry -> ClickHouse, each fix once (`npm run analytics:rebuild` recomputes rollups)
services/outbox-relay      outbox rows -> state.changes, exactly once
services/edge-agent        store-and-forward agent, signed fixes, regional failover
services/fleet-sim         simulated vans over MQTT
packages/                  contracts, kafka, db, positions, geofences, analytics, edge-sync, telemetry, devices
web/                       live map: React, MapLibre GL, deck.gl
db/                        TimescaleDB and ClickHouse migrations
infra/compose              dev stack, shared telemetry stack, three regions
deploy/                    images, Helm chart, Kustomize, Terraform, Argo CD, Chaos Mesh, kind
scripts/                   PKI, deploy checks, kind demo, regions harness and demo, chaos suites
tests/                     integration, e2e, load and benchmark
design/, docs/             roadmap, specification, ADRs, reports, deployment guide
```

## Documentation

- [Deployment guide](docs/deployment-guide.md), [reports and ADRs](docs/README.md)
- [Specification](design/spec.md): the problem, use cases, stack, architecture and
  schema this was built from
- [Build roadmap](design/build-roadmap.md)
