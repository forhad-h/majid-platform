# Ibn Majid developer commands. Run `make help` for the list.
COMPOSE := docker compose -f infra/compose/docker-compose.yml
COMPOSE_OBS := $(COMPOSE) -f infra/compose/docker-compose.observability.yml
FIXTURE := services/opensky-adapter/fixtures/states-sample.json

# Load .env if present so make targets and services share settings.
ifneq (,$(wildcard .env))
include .env
export
endif

.DEFAULT_GOAL := help

.PHONY: help
help: ## List targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

.PHONY: install
install: ## Install Node dependencies
	npm ci

.PHONY: up
up: ## Start Redpanda, TimescaleDB, Redis, EMQX, ClickHouse and the archive store, then migrate, create topics and register schemas
	@test -f .tmp/pki/device-ca.crt || scripts/dev-pki.sh init
	$(COMPOSE) up -d --wait redpanda timescaledb redis emqx clickhouse s3
	$(COMPOSE) run --rm s3-init
	$(MAKE) migrate topics schema analytics-migrate

.PHONY: down
down: ## Stop the dev stack (keeps data)
	$(COMPOSE) down

.PHONY: reset
reset: ## Stop the dev stack and delete its data
	$(COMPOSE) down -v

.PHONY: console
console: ## Start the Redpanda Console UI on :8088
	$(COMPOSE) --profile tools up -d console

.PHONY: migrate
migrate: ## Apply database migrations
	npm run db:migrate

.PHONY: topics
topics: ## Create Kafka topics (idempotent)
	npm run kafka:topics

.PHONY: analytics-migrate
analytics-migrate: ## Create the ClickHouse analytics tables and rollups (idempotent)
	npm run analytics:migrate

.PHONY: terraform-clickhouse-check
terraform-clickhouse-check: ## Run the Terraform ClickHouse replica pair's settings in containers and check replication
	deploy/terraform/aws/cloud-init/clickhouse-replicas-check.sh

.PHONY: terraform-clickhouse-services-check
terraform-clickhouse-services-check: ## The same replica pair with the analytics sink running through a replica failover (needs the services image: SERVICES_IMAGE, default majid-services:dev)
	SERVICES_IMAGE=$${SERVICES_IMAGE:-majid-services:dev} deploy/terraform/aws/cloud-init/clickhouse-replicas-check.sh

.PHONY: terraform-timescale-check
terraform-timescale-check: ## Run the Terraform TimescaleDB failover settings (Patroni, etcd) in containers and fail the primary over
	deploy/terraform/aws/cloud-init/timescale-failover-check.sh

.PHONY: terraform-timescale-services-check
terraform-timescale-services-check: ## The same failover with the gateway, writer, alert engine and analytics sink running on it (needs the services image: SERVICES_IMAGE, default majid-services:dev)
	SERVICES_IMAGE=$${SERVICES_IMAGE:-majid-services:dev} deploy/terraform/aws/cloud-init/timescale-failover-check.sh

.PHONY: archive
archive: ## Archive fixes older than 30 days from ClickHouse to the object store as Parquet (one file per day and source)
	ARCHIVE_S3_URL=$${ARCHIVE_S3_URL:-http://s3:9000/majid-archive} ARCHIVE_S3_ACCESS_KEY=$${ARCHIVE_S3_ACCESS_KEY-majid-archive} \
	  ARCHIVE_S3_SECRET_KEY=$${ARCHIVE_S3_SECRET_KEY-majid-archive-dev} npm run analytics:archive -- $(ARGS)

.PHONY: schema
schema: ## Register the v2 telemetry schema (Protobuf, BACKWARD) on the schema registry
	npm run schema:register

.PHONY: dev-mqtt-bridge
dev-mqtt-bridge: ## Bridge fleet/+/telemetry from EMQX to Kafka
	npm run dev:mqtt-bridge

.PHONY: dev-fleet-sim
dev-fleet-sim: ## Drive 1,000 simulated vans around Zurich over MQTT (FLEET_SIZE to change)
	npm run dev:fleet-sim

.PHONY: dev-alert-engine
dev-alert-engine: ## Evaluate telemetry against geofences and the sudden-stop rule (alerts topic and table)
	npm run dev:alert-engine

.PHONY: dev-analytics-sink
dev-analytics-sink: ## Copy telemetry.raw into ClickHouse for analytics
	npm run dev:analytics-sink

.PHONY: dev-outbox-relay
dev-outbox-relay: ## Move geofence and device changes from the outbox to Kafka exactly once (state.changes)
	npm run dev:outbox-relay

.PHONY: dlq
dlq: ## List the telemetry DLQ (npm run dlq -- replay --error TEXT --yes to send messages back)
	npm run dlq -- list

.PHONY: edge-replay
edge-replay: ## Merge two divergent edges' changes in both orders and show they converge (npm run edge-replay -- --asset KEY for a stored asset)
	npm run edge-replay

COMPOSE_REGIONS := docker compose -f infra/compose/docker-compose.regions.yml

.PHONY: regions-up
regions-up: ## Start three regions on this machine: a Redpanda and a MirrorMaker 2 each, one shared Postgres and Redis
	$(COMPOSE_REGIONS) up -d --wait

.PHONY: regions-demo
regions-demo: ## Kill region a under load, fail over, restore it, check every region has every fix (.tmp/regions/report.json)
	npm run regions:demo

.PHONY: chaos
chaos: ## Chaos suite on the three regions (make regions-up first): five faults under load, report in .tmp/chaos
	npm run chaos

.PHONY: chaos-kind
chaos-kind: ## Chaos Mesh experiments on the kind cluster from make kind-demo (report in .tmp/chaos-kind)
	scripts/chaos-kind.sh

.PHONY: regions-down
regions-down: ## Stop the three regions and delete their data
	$(COMPOSE_REGIONS) down -v

.PHONY: auth-up
auth-up: ## Start a dev Keycloak (:8180) for sign-in on the map and the query API (see OIDC_* in .env.example)
	$(COMPOSE) up -d --wait keycloak
	@echo "Keycloak: http://localhost:8180 (admin / admin); realm majid, users dana / omar / vera, password majid-demo"

.PHONY: obs-up
obs-up: ## Start the shared Collector + OpenObserve (UI :5080) and forward TimescaleDB, Redis and Redpanda logs to it
	$(COMPOSE_OBS) up -d openobserve otel-collector
	$(COMPOSE_OBS) up -d --wait redpanda timescaledb redis
	@echo "OpenObserve: http://localhost:5080 (admin@majid.local / Majid-dev-2026!); make obs-dashboards adds the overview dashboard"

.PHONY: obs-down
obs-down: ## Stop the telemetry stack (the dev stack keeps running, logging as before after make up)
	$(COMPOSE_OBS) stop otel-collector openobserve

.PHONY: obs-dashboards
obs-dashboards: ## Import the OpenObserve dashboards in infra/observability/dashboards (and check every panel's query)
	OPENOBSERVE_USER=admin@majid.local OPENOBSERVE_PASSWORD='Majid-dev-2026!' node node_modules/bayt-al-hikma/infra/observability/dashboards.mjs infra/observability/dashboards --verify

.PHONY: obs-alerts
obs-alerts: ## Import the OpenObserve alerts in infra/observability/alerts, check their queries and that each one reaches its webhook
	OPENOBSERVE_USER=admin@majid.local OPENOBSERVE_PASSWORD='Majid-dev-2026!' OBS_ALERT_DESTINATION=majid-alerts node node_modules/bayt-al-hikma/infra/observability/alerts.mjs infra/observability/alerts --fire

.PHONY: obs-alerts-listen
obs-alerts-listen: ## Print OpenObserve alert notifications as they arrive (the alerts' development webhook, :9099)
	node node_modules/bayt-al-hikma/infra/observability/alerts.mjs listen

.PHONY: obs-smoke
obs-smoke: ## Send a traced fix through the gateway and writer and check the trace, metrics and database logs reach OpenObserve
	npm run obs:smoke

.PHONY: images
images: ## Build the services image and the map image (plan 15)
	docker build -t majid-services:dev .
	docker build -f deploy/docker/web.Dockerfile -t majid-web:dev .

.PHONY: kind-up
kind-up: ## Create the local kind cluster
	kind get clusters | grep -qx majid || kind create cluster --name majid --config deploy/kind/cluster.yaml

.PHONY: kind-demo
kind-demo: ## Build the images, helm install on kind, and send one fix from the gateway to the query API
	scripts/kind-demo.sh

.PHONY: gateway-mtls-kind
gateway-mtls-kind: ## The gateway with mTLS as production runs it, on the kind cluster from make kind-demo
	scripts/gateway-mtls-kind.sh

.PHONY: registry-kind
registry-kind: ## The production schema registry on the kind cluster from make kind-demo: the platform's registry calls, a node lost
	scripts/registry-kind.sh

.PHONY: vault-kind
vault-kind: ## Vault on the kind cluster from make kind-demo: Terraform's values, vault-config applied, the release on Vault Agent
	scripts/vault-kind.sh

.PHONY: kind-down
kind-down: ## Delete the local kind cluster
	kind delete cluster --name majid

.PHONY: deploy-check
deploy-check: ## Lint and validate the Helm chart, Kustomize overlays, Argo CD apps and Terraform (needs helm, kubectl, kubeconform)
	scripts/deploy-check.sh

.PHONY: pki
pki: ## Create a dev device CA, a gateway certificate, and a certificate and signing key for van-0001 in .tmp/pki
	scripts/dev-pki.sh init
	scripts/dev-pki.sh device van-0001

.PHONY: dev-edge-agent
dev-edge-agent: ## Run a signed edge agent for van-0001 against the mTLS gateway (make pki and register it with its public key first)
	npm run dev:edge-agent

.PHONY: dev-gateway-mtls
dev-gateway-mtls: ## Run the gateway with mTLS on :8080 (make pki and register devices first: npm run devices -- add van-0001)
	GATEWAY_TLS=mtls npm run dev:gateway

.PHONY: dev-gateway
dev-gateway: ## Run the ingestion gateway on :8080
	npm run dev:gateway

.PHONY: dev-writer
dev-writer: ## Run the Kafka -> TimescaleDB writer
	npm run dev:writer

.PHONY: dev-adapter
dev-adapter: ## Poll live OpenSky aircraft into Kafka (anonymous, credit-budgeted)
	npm run dev:adapter

.PHONY: dev-adapter-sim
dev-adapter-sim: ## Replay the synthetic OpenSky fixture every 10 s (no network needed)
	OPENSKY_FIXTURE=$(FIXTURE) npm run dev:adapter

.PHONY: dev-position-cache
dev-position-cache: ## Keep the Redis current-position cache from telemetry.raw
	npm run dev:position-cache

.PHONY: dev-query-api
dev-query-api: ## Run the read API for the map on :8090
	npm run dev:query-api

.PHONY: dev-live-gateway
dev-live-gateway: ## Run the WebSocket gateway for live map updates on :8091
	npm run dev:live-gateway

.PHONY: dev-web
dev-web: ## Run the live map on :5173 (needs dev-live-gateway, dev-query-api for the fallback)
	npm run dev:web

.PHONY: build-web
build-web: ## Build the map for production into web/dist
	npm run build:web

.PHONY: redis-cli
redis-cli: ## Open redis-cli in the Redis container
	$(COMPOSE) exec redis redis-cli

.PHONY: psql
psql: ## Open psql in the database container
	$(COMPOSE) exec timescaledb psql -U majid -d majid

.PHONY: latest
latest: ## Show the latest position of each asset
	$(COMPOSE) exec timescaledb psql -U majid -d majid -c "SELECT source, external_id, callsign, ts, round(ST_Y(geom)::numeric, 4) AS lat, round(ST_X(geom)::numeric, 4) AS lon, h3_cell FROM asset_latest_position ORDER BY ts DESC LIMIT 25"

.PHONY: typecheck
typecheck: ## Type-check all workspaces
	npm run typecheck

.PHONY: test
test: ## Unit tests
	npm test

.PHONY: test-integration
test-integration: ## Integration tests against the running dev stack (make up first)
	npm run test:integration

.PHONY: e2e-map
e2e-map: ## Browser smoke test of the map (needs the slice, position cache, both APIs and the map running)
	npm run test:e2e

.PHONY: load-ingest
load-ingest: ## Load test Kafka -> TimescaleDB with 1M events and 2 writers (make up first)
	npm run load:ingest -- --events 1000000 --writers 2 --report .tmp/load-ingest.md

.PHONY: load-gateway
load-gateway: ## Load test the ingest gateway with k6 for 30 s (run make dev-gateway first)
	docker run --rm --network host -v "$(CURDIR)/tests/load:/load" grafana/k6:1.4.2 run /load/gateway.k6.js

.PHONY: bench-analytics
bench-analytics: ## Seed 50M fixes over 30 days in ClickHouse and time the dashboard queries
	npm run bench:analytics -- --rows 50000000 --report .tmp/bench-analytics.md

.PHONY: bench-geo
bench-geo: ## Benchmark the geospatial queries on 100K seeded assets (make up first)
	npm run bench:geo -- --report .tmp/bench-geo.md

.PHONY: check
check: typecheck test ## Type-check and unit tests
