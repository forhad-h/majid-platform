# Ibn Majid developer commands. Run `make help` for the list.
COMPOSE := docker compose -f infra/compose/docker-compose.yml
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
up: ## Start Redpanda and TimescaleDB, then migrate and create topics
	$(COMPOSE) up -d --wait redpanda timescaledb
	$(MAKE) migrate topics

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

.PHONY: dev-query-api
dev-query-api: ## Run the read API for the map on :8090
	npm run dev:query-api

.PHONY: dev-web
dev-web: ## Run the live map on :5173 (needs dev-query-api)
	npm run dev:web

.PHONY: build-web
build-web: ## Build the map for production into web/dist
	npm run build:web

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
e2e-map: ## Browser smoke test of the map (needs the slice, dev-query-api and dev-web running)
	npm run test:e2e

.PHONY: check
check: typecheck test ## Type-check and unit tests
