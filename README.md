<div align="center">

# Ibn Majid — Distributed Real-Time Asset Tracking & Telemetry

**100K+ events/sec. Edge-first. Sub-100ms geospatial queries.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Status: Phase 1](https://img.shields.io/badge/Status-Phase%201%20in%20progress-blueviolet)](#-repository-status)
[![Stack: Kafka · Flink · TimescaleDB · CRDTs](https://img.shields.io/badge/Stack-Kafka%20%C2%B7%20Flink%20%C2%B7%20TimescaleDB%20%C2%B7%20CRDTs-0078D4)](#-technology-stack)
[![Defense + Commercial](https://img.shields.io/badge/Domain-Defense%20%2B%20Commercial-success)](#-use-cases)

> *"Real-time visibility for everything that moves — from armored convoys to delivery fleets."*

**Part of a 5-project intelligence-platform portfolio.** See [idrisi-platform](https://github.com/forhad-h/idrisi-platform) (sense), [haytham-platform](https://github.com/forhad-h/haytham-platform) (test), [nizam-platform](https://github.com/forhad-h/nizam-platform) (decide), and [ibn-sina-platform](https://github.com/forhad-h/ibn-sina-platform) (reason).

</div>

---

## Elevator Pitch

Ibn Majid is a **production-grade, geospatial-first telemetry platform** for tracking any mobile asset — fleets, vessels, aircraft, personnel, convoys — at 100K+ events per second. Edge devices buffer and sign telemetry offline; CRDTs merge state on reconnect. Multi-region active-active with <60s failover and exactly-once semantics.

This is the literal architecture of **Uber Movement, DoorDash Drive, BlueDot, and military Blue Force Tracking (BFT)** systems — built as an open, modern platform.

**Dual-use**: Blue Force Tracking (defense) + commercial fleet management, last-mile delivery, maritime shipping, construction equipment, and humanitarian logistics.

---

## 🚧 Repository status

Phase 1 has started. Working today: live OpenSky aircraft (or a replayed sample)
flowing through Redpanda into TimescaleDB, with H3 cells computed on insert, an
HTTP ingestion gateway with idempotency keys, a Redis current-position cache, and a
live web map that receives new fixes over WebSocket within a fraction of a second, and
radius, polygon, H3 and history queries (5 km over 100K assets: p99 about 20 ms). The plan for the rest is in
[design/build-roadmap.md](design/build-roadmap.md); early decisions are in
[docs/adr](docs/adr).

### Quick start

Needs Docker and Node 22.

```bash
npm ci
make up                 # Redpanda + TimescaleDB + Redis, migrations, topics
make dev-writer         # terminal 1: Kafka -> TimescaleDB
make dev-position-cache # terminal 2: Kafka -> Redis position cache + update channel
make dev-adapter        # terminal 3: live OpenSky (anonymous, about one poll every 3.6 min)
# or: make dev-adapter-sim   replays a synthetic sample every 10 s, no network needed
make latest             # latest position per asset
make dev-query-api      # terminal 4: read API for the map on :8090
make dev-live-gateway   # terminal 5: WebSocket push for the map on :8091
make dev-web            # terminal 6: the live map on http://localhost:5173
```

Send your own telemetry through the gateway (`make dev-gateway`, port 8080):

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
curl 'localhost:8090/v1/assets/near?lon=8.55&lat=47.45&radius_m=5000&from=2026-12-22T10:00:00Z'  # who passed by
curl 'localhost:8090/v1/assets/opensky-sim:5ab001/history'                     # one track, last hour
```

`make bench-geo` benchmarks them on 100K seeded assets.

Devices for the mTLS gateway are managed with `npm run devices -- add|revoke|list`;
`npm run devices -- audit` shows who changed what and checks the tamper-evident
audit chain ([ADR 0015](docs/adr/0015-device-audit-log.md)).

`make test` runs unit tests; `make test-integration` runs the end-to-end tests
against the dev stack; `make e2e-map` checks the running map in headless Chromium. `make help` lists everything.

On Kubernetes (needs kind, helm and kubectl):

```bash
make kind-up kind-demo   # build images, helm install on kind, one fix through gateway and query API
```

The chart is in `deploy/helm/majid`, overlays for dev and prod in
`deploy/kustomize`, Terraform for AWS in `deploy/terraform/aws` and Argo CD apps in
`deploy/argocd` ([ADR 0014](docs/adr/0014-kubernetes.md)).

Three regions, active-active, on one machine (plan 16):

```bash
make regions-up regions-demo   # kill region a under load: the edge agent fails over, every region keeps every fix
```

Each region has its own Redpanda, gateway and writer; MirrorMaker 2 copies every
region's `telemetry.raw` into the others. Edge agents take a list of regional
gateways (`EDGE_GATEWAY_URLS=eu=https://...,us=https://...`) and fail over on a
refused connection, a timeout or a 503 ([ADR 0016](docs/adr/0016-multi-region.md)).
Last run: failover in under half a second, nothing lost in any region.

`make regions-up chaos` runs the chaos suite on those regions: a frozen broker, a
lost region, a network partition between regions, and gateway and writer crashes,
each under load, each checked for lost fixes and recovery time
([ADR 0017](docs/adr/0017-chaos.md)). `deploy/chaos` has the Chaos Mesh experiments
for a cluster; CI runs two of them on kind (`make chaos-kind`).

### Layout

```
packages/contracts     telemetry event (from bayt-al-hikma) and topic names
packages/positions     Redis current-position cache and update channel
packages/kafka         Kafka client, idempotent producer, topic setup
packages/db            Postgres pool and migration runner
services/opensky-adapter   OpenSky -> telemetry.raw
services/telemetry-writer  telemetry.raw -> TimescaleDB (+ DLQ)
services/ingest-gateway    HTTP -> telemetry.raw
services/position-cache    telemetry.raw -> Redis GEO cache, publishes each change
services/query-api         positions and history: latest, near, within, h3, per-asset tracks
services/live-gateway      WebSocket push of position changes per viewport (/v1/live)
web/                       live map: React, MapLibre GL, deck.gl
db/migrations          SQL migrations (schema from section 8)
tests/bench            geospatial query benchmark
infra/compose          dev stack (and the shared telemetry stack, make obs-up; three regions, make regions-up)
scripts/regions        three-region harness and failover demo
scripts/chaos          chaos suite on the three regions
deploy/                images, Helm chart, Kustomize overlays, Terraform, Argo CD, kind
edge/                  edge agents (later plans)
design/, docs/         roadmap and ADRs
```

---

## 1. The Problem We're Solving

Companies with mobile assets (fleets, equipment, personnel in the field) have **no single source of truth** for where their things are. Existing solutions fall short:

- **Commercial GPS trackers** (Geotab, Samsara, Verizon Connect) are expensive ($25-$100/vehicle/month), lock you into vendor ecosystems, and fail offline.
- **Defense Blue Force Tracking (BFT)** systems (FBCB2, JDTCS) are 1990s-era, proprietary, and don't work in denied/jammed environments.
- **Generic IoT platforms** (AWS IoT, Azure IoT) lack geospatial intelligence baked in.

We build a **production-grade, geospatial-first telemetry platform** that:

- Ingests 100K+ telemetry events/second from geographically distributed assets
- Provides sub-100ms geospatial queries ("find all units within 5km of point X")
- Functions in **denied/jammed/intermittent-connectivity environments** via edge store-and-forward
- Uses **CRDT-based conflict resolution** when edge reconnects
- Guarantees **exactly-once delivery** via the transactional outbox pattern
- Is **multi-region active-active** with <60s failover

This is the literal architecture of Uber Movement, DoorDash Drive, BlueDot (COVID tracking), and military Blue Force Tracking systems — built as an open, modern platform.

---

## 2. Why This Project Wins

| Reason | Detail |
|---|---|
| **Massive commercial market** | $50B+ fleet management market; logistics is one of the fastest-growing software verticals |
| **Defense pedigree** | Direct lineage to Blue Force Tracking (BFT), GPS-based logistics, Link 16 tactical networks |
| **Resume signal** | "Streaming systems + geospatial" is rare and high-value |
| **Reuses al-Idrisi infrastructure** | PostGIS + H3 + Redis + WebSocket foundation already established in [al-Idrisi](https://github.com/forhad-h/idrisi-platform) |
| **Edge computing angle** | CRDTs + offline-first sync is a hot 2026 skill |

---

## 3. Defense Use Cases

- **Blue Force Tracking (BFT)**: Real-time friendly-force location to prevent fratricide incidents
- **Convoy logistics**: Monitor supply convoys in contested environments with intermittent comms
- **Personnel tracking**: Soldiers, first responders, diplomatic security details
- **Range safety**: Track drones, projectiles, personnel during live-fire exercises
- **Humanitarian Assistance / Disaster Relief (HADR)**: Coordinate relief convoys
- **NATO interoperability**: STANAG 4586 (UAV control), NATO Friendly Force Tracking (NFFT)

**Standards Touchpoints**: STANAG 4586, NATO NFFT, ITAR/EAR export controls, FedRAMP, IL5/IL6 cloud requirements.

---

## 4. Commercial / Client Use Cases

- **Logistics & Last-Mile Delivery**: Real-time fleet visibility for FedEx, Maersk, UPS-style operations
- **Maritime Shipping**: Vessel tracking for shipping companies, port authorities
- **Construction & Heavy Equipment**: Asset utilization, theft prevention ($1B+/year theft problem)
- **Agriculture**: Autonomous tractor and drone fleet coordination (John Deere, CNH Industrial)
- **Wildlife Conservation**: Ranger patrol tracking in reserves, endangered species monitoring
- **Disaster Response**: FEMA, Red Cross, humanitarian NGOs coordinating in damaged infrastructure
- **Pharmaceutical / Cold Chain**: Tamper-evident location verification for regulatory compliance

### Rebrand-able Product Names
- **"FleetSight"** — Logistics & delivery
- **"MarineTrack"** — Commercial shipping & port operations
- **"AssetPulse"** — Construction & mining
- **"GuardTrack"** — Wildlife rangers & park services
- **"ConvoyOps"** — Defense & security

---

## 5. Technology Stack

### Frontend
| Tech | Purpose |
|---|---|
| **React 18 + TypeScript** | Type-safe UI |
| **Mapbox GL JS / MapLibre** | High-performance WebGL mapping |
| **deck.gl** | GPU-accelerated layers (heatmaps, clusters, 3D extrusions, paths) |
| **TanStack Query** | Server state |
| **Zustand** | Client state |
| **Recharts / visx** | Operational dashboards |
| **Time-slider library** | Historical playback |

### Backend
| Tech | Purpose |
|---|---|
| **Node.js + Fastify** (or **Go + Gin** for lower latency) | Ingestion APIs |
| **Rust** | Performance-critical geospatial services |
| **Apache Kafka / Redpanda** | Durable event backbone |
| **Apache Flink / ksqlDB** | Stream processing, complex event processing |
| **gRPC + Protocol Buffers** | Service-to-service |
| **WebSockets / SSE** | Real-time push |

### Data Layer
| Tech | Purpose |
|---|---|
| **TimescaleDB / InfluxDB** | Time-series telemetry |
| **PostGIS** | Geospatial relational queries |
| **Redis** | Hot-path geospatial (GEO commands) + pub/sub |
| **ClickHouse** | Analytical queries on historical data |
| **Apache Iceberg / Delta Lake** | Data lake for archival |
| **MinIO / S3** | Object storage for dashcam/drone footage |

### Edge / IoT
| Tech | Purpose |
|---|---|
| **MQTT (Mosquitto / EMQX)** | Lightweight IoT protocol |
| **AWS IoT Core / Azure IoT Hub** | Optional managed gateway |
| **Tauri / Flutter** | Cross-platform edge apps |
| **Embedded Rust/C on ESP32 / Raspberry Pi** | Hardware integration demos |
| **CRDT libraries (Automerge, Yjs)** | Conflict-free edge sync |

### Infrastructure & DevOps
| Tech | Purpose |
|---|---|
| **Kubernetes (EKS/GKE)** | Container orchestration |
| **Helm + Kustomize** | Deployment manifests |
| **Terraform / Pulumi** | IaC |
| **Istio / Linkerd** | Service mesh, mTLS |
| **ArgoCD** | GitOps |
| **Vault** | Secrets |

### Observability
| Tech | Purpose |
|---|---|
| **OpenTelemetry** | Distributed tracing |
| **Prometheus + Grafana** | Metrics |
| **Loki / ELK** | Logs |
| **Jaeger / Tempo** | Trace analysis |
| **Chaos Mesh / Gremlin** | Chaos engineering |

### Security
| Tech | Purpose |
|---|---|
| **OpenSSL / Libsodium** | Encryption primitives |
| **OPA (Open Policy Agent)** | ABAC policy |
| **Keycloak / Auth0** | Identity & SSO |
| **Trivy / Snyk** | Container & dependency scanning |

---

## 6. Real Data Sources

For testing/demos, treat **aircraft, vessels, and public vehicles** as proxies for "assets" — they emit the same telemetry shape (position, heading, speed, timestamp) you'd build for any fleet.

### Tier 1 — Start Here (no API key)

| Source | URL | What It Gives | Asset Proxy |
|---|---|---|---|
| **OpenSky Network** | https://opensky-network.org/apidoc/ | Live ADS-B aircraft: position, altitude, heading, velocity, callsign, squawk | Aircraft fleet |
| **AISStream** | https://aisstream.io | Live vessel positions, course, speed, vessel type, MMSI | Maritime fleet |
| **USGS Earthquake Feed** | https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php | Seismic events | Natural event tracking |
| **GBFS (Bikeshare)** | https://github.com/MobilityData/gbfs | Real bike/scooter positions globally | Urban mobility fleet |
| **OpenChargeMap** | https://openchargemap.org/site/develop/api | EV charger locations + status | Static asset registry |

### Tier 2 — Add After MVP

| Source | URL | What It Gives |
|---|---|---|
| **NYC Open Data (TLC)** | https://www.nyc.gov/site/tlc/about/tlc-trip-record-data.page | NYC taxi GPS traces (yellow + green) |
| **MTA Bus Time API** | https://www.mta.info/developers | NYC bus real-time positions |
| **WMATA API** | https://developer.wmata.com/ | Washington DC transit |
| **BART API** | https://www.bart.gov/schedules/developers/api | Bay Area Rapid Transit |
| **TfL Unified API** | https://tfl.gov.uk/info-for/open-data-users/ | London transport (buses, tubes, bikes) |

### Tier 3 — Simulated Hardware

For the **edge device** aspect of this project (store-and-forward, CRDT sync), you'll need to simulate. Use:

- **MQTT mock publishers** — Python script publishing random GPS paths
- **Grafana GPS simulator** — https://github.com/rickycorte/gps-simulator
- **Open-source flight generators** that emit OpenSky-format payloads

**Hardware demos** (later):
- Raspberry Pi + GPS dongle publishing MQTT
- ESP32 + cellular module for true disconnected operation
- Android phone with Mock GPS app publishing telemetry

---

## 7. Architecture Overview

```
┌──────────────────────────────────────────────────────────┐
│ Edge Devices (Assets)                                     │
│   - GPS receivers, MQTT clients, store-and-forward buffer │
│   - CRDT-based local state, cryptographic signing         │
└────────────────────────┬─────────────────────────────────┘
                         │ MQTT / HTTPS / gRPC
                         │
┌────────────────────────▼─────────────────────────────────┐
│ Ingestion Gateway (regional)                              │
│   - mTLS termination, schema validation (Avro/Protobuf)   │
│   - Idempotent producers (dedup keys)                     │
│   - Local buffer → Kafka producer                         │
└────────────────────────┬─────────────────────────────────┘
                         │
┌────────────────────────▼─────────────────────────────────┐
│ Kafka / Redpanda (regional, mirrored cross-region)        │
│   - Topics: telemetry.raw, telemetry.dlq, alerts         │
└────────────────────────┬─────────────────────────────────┘
                         │
┌────────────────────────▼─────────────────────────────────┐
│ Stream Processing (Flink / ksqlDB)                        │
│   - Geofence evaluation (H3-indexed)                      │
│   - Anomaly detection (DBSCAN, sudden stops)              │
│   - Enrichment (join with entity metadata)                │
│   - Downsampling for cold storage                         │
└────────────────────────┬─────────────────────────────────┘
                         │
┌────────────────────────▼─────────────────────────────────┐
│ Storage                                                   │
│   - TimescaleDB (hot tracks, last 7 days)                 │
│   - ClickHouse (analytical aggregates)                    │
│   - PostGIS (entity metadata, geofences)                 │
│   - Redis (current position cache, GEO sets)              │
│   - S3 / Iceberg (cold archive, > 30 days)                │
└────────────────────────┬─────────────────────────────────┘
                         │
┌────────────────────────▼─────────────────────────────────┐
│ APIs & Realtime                                            │
│   - gRPC services for internal queries                    │
│   - GraphQL/REST for dashboards                           │
│   - WebSocket fanout (Redis Streams)                      │
└──────────────────────────────────────────────────────────┘
```

---

## 8. Database Schema (Core Tables)

```sql
-- Enable extensions
CREATE EXTENSION postgis;
CREATE EXTENSION timescaledb;

-- Assets (the things being tracked)
CREATE TABLE assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id TEXT NOT NULL,             -- IMEI, vehicle plate, callsign
  source TEXT NOT NULL,                  -- 'opensky', 'fleet-mqtt', 'sim'
  asset_type TEXT NOT NULL,              -- 'vehicle', 'aircraft', 'vessel', 'person'
  callsign TEXT,
  metadata JSONB DEFAULT '{}',
  classification TEXT DEFAULT 'UNCLASS',
  enrolled_at TIMESTAMPTZ DEFAULT NOW(),
  retired_at TIMESTAMPTZ,
  UNIQUE(source, external_id)
);

-- Telemetry (time-series, partitioned)
CREATE TABLE telemetry (
  asset_id UUID REFERENCES assets(id) ON DELETE CASCADE,
  ts TIMESTAMPTZ NOT NULL,
  geom GEOMETRY(Point, 4326) NOT NULL,
  speed_mps REAL,
  heading_deg REAL,
  altitude_m REAL,
  accuracy_m REAL,
  battery_pct REAL,
  source TEXT NOT NULL,                  -- ingestion source channel
  h3_cell BIGINT,                        -- pre-computed H3 cell
  signature TEXT,                        -- cryptographic signature from edge
  received_at TIMESTAMPTZ DEFAULT NOW()
);
SELECT create_hypertable('telemetry', 'ts');

CREATE INDEX telemetry_asset_ts ON telemetry (asset_id, ts DESC);
CREATE INDEX telemetry_geom_gist ON telemetry USING GIST (geom);
CREATE INDEX telemetry_h3 ON telemetry (h3_cell, ts DESC);

-- Geofences (same schema as al-Idrisi)
CREATE TABLE geofences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  description TEXT,
  geom GEOMETRY(Polygon, 4326) NOT NULL,
  classification TEXT DEFAULT 'UNCLASS',
  active BOOLEAN DEFAULT true,
  created_by UUID,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Edge sync log (CRDT operations)
CREATE TABLE edge_sync_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id UUID REFERENCES assets(id),
  edge_device_id TEXT NOT NULL,
  crdt_op JSONB NOT NULL,                -- serialized CRDT operation
  lamport_ts BIGINT NOT NULL,
  applied_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(edge_device_id, lamport_ts)
);

-- Alerts (rule firings)
CREATE TABLE alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id UUID,
  asset_id UUID REFERENCES assets(id),
  geofence_id UUID REFERENCES geofences(id),
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  context JSONB,
  triggered_at TIMESTAMPTZ DEFAULT NOW(),
  acknowledged_at TIMESTAMPTZ,
  acknowledged_by UUID
);
```

---

## 9. Implementation Roadmap (10-Week MVP, after al-Idrisi)

### Phase 1 — Ingestion Pipeline (Weeks 1-2)
**Goal**: 100K events/sec Kafka pipeline

- [ ] Kafka / Redpanda cluster (Docker Compose for dev)
- [ ] Ingestion gateway (Fastify + mTLS + idempotency)
- [ ] MQTT bridge for IoT devices (EMQX)
- [ ] OpenSky → Kafka adapter (treat aircraft as fleet assets)
- [ ] Schema Registry with Avro/Protobuf
- [ ] k6 load test: 100K events/sec

### Phase 2 — Real-Time Geospatial Queries (Weeks 3-4)
**Goal**: Sub-100ms proximity queries

- [ ] TimescaleDB hypertable with retention policies
- [ ] Redis GEO commands for current-position cache
- [ ] H3 indexing utility (precomputed on insert)
- [ ] PostGIS spatial queries (within radius, within polygon)
- [ ] ClickHouse for analytical aggregations
- [ ] WebSocket gateway with Redis adapter

### Phase 3 — Edge Sync (Weeks 5-7)
**Goal**: Offline-first edge devices with CRDTs

- [ ] Automerge or Yjs CRDT library integration
- [ ] Edge agent simulator (Raspberry Pi emulator)
- [ ] Store-and-forward buffer with cryptographic signing
- [ ] Lamport timestamp ordering
- [ ] Conflict resolution on reconnect
- [ ] Replay tool to demonstrate CRDT merge correctness

### Phase 4 — Reliability & Failover (Weeks 8-9)
**Goal**: Multi-region active-active, chaos-tested

- [ ] Multi-region Kafka mirror (MirrorMaker 2)
- [ ] Active-active API deployment (3 regions)
- [ ] Health-checked failover (<60s RTO)
- [ ] Transactional outbox pattern for exactly-once
- [ ] Dead-letter queue handling
- [ ] Chaos Mesh scenarios: broker partition, region failover, network partition

### Phase 5 — Production Polish (Week 10)
- [ ] OpenTelemetry instrumentation
- [ ] Grafana dashboards (throughput, latency, error rates, queue lag)
- [ ] Load test reports published
- [ ] ADR documents
- [ ] Production deployment guide

---

## 10. Portfolio Talking Points

- **Scale**: "Designed for 100K EPS, benchmarked at 180K with p99 < 100ms"
- **Edge-first design**: "Edge devices buffer up to 72 hours of telemetry, signed with device-specific keys, sync via CRDTs on reconnect"
- **Exactly-once semantics**: "Transactional outbox pattern + idempotent producers, zero data loss in chaos tests"
- **Multi-region**: "Active-active across 3 regions, <60s failover, RPO <1s"
- **Geospatial depth**: "H3 hexagonal indexing enables sub-100ms proximity queries on 100K+ assets"
- **Defense pedigree**: "Designed against NATO NFFT and STANAG 4586 interoperability requirements"

---

## 11. Resume Bullet (Drop-In)

> **Distributed Real-Time Asset Tracking Platform**
> Production-grade telemetry platform ingesting 100K+ events/second from GPS-equipped assets (vehicles, vessels, aircraft) across multi-region active-active deployment. Built event-driven pipeline (Kafka + Flink + Redis Streams) with TimescaleDB + PostGIS + H3 for sub-100ms geospatial queries. Implemented CRDT-based edge sync for disconnected operation, exactly-once semantics via transactional outbox, and chaos-tested multi-region failover. Dual-use: Blue Force Tracking (defense) + fleet management (commercial).

---

## 12. Open-Source Inspirations

- **Uber Movement** — https://movement.uber.com (architecture reference)
- **DoorDash Drive** — Real-time delivery tracking architecture
- **Hypercore** — https://github.com/holepunchto/hypercore (CRDTs for distributed sync)
- **Automerge** — https://github.com/automerge/automerge
- **Yjs** — https://github.com/yjs/yjs

---

## 13. Implementation Considerations

- **Backend-heavy architecture** — requires Kafka, edge agents, CRDTs, and multi-region deployment
- **Lower visual profile than [al-Idrisi](https://github.com/forhad-h/idrisi-platform)** — a moving-dot map is less visually striking than a multi-layer GEOINT fusion map
- **Reuses the [al-Idrisi](https://github.com/forhad-h/idrisi-platform) foundation** — PostGIS + H3 + Redis + WebSocket patterns are already established
- **High commercial ceiling but longer time-to-credibility** — the value shows at scale, not in early demos
- Implementation should follow the [al-Idrisi](https://github.com/forhad-h/idrisi-platform) geo pipeline, then add Kafka, edge, and CRDT layers

---

*Ibn Majid extends al-Idrisi with high-throughput streaming and edge-first delivery. Implementation assumes the al-Idrisi geospatial and ingestion foundation is already in place.*