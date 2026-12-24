# ADR 0013: Observability on the shared Collector and OpenObserve

Date: 2026-12-23 · Status: accepted

## Context

Plan 14 asks for traces across the gateway, Kafka and the writer, metrics for
throughput, lag, latency and errors, dashboards and logs, with one trace from an
HTTP request to the database row. al-Idrisi Plan 07 already built a telemetry
stack (OpenTelemetry Collector in front of OpenObserve) and al-Idrisi Plan 06 put
the SDK helpers in bayt-al-hikma. The roadmap's Prometheus, Grafana and Loki would
be a second stack for the same job.

## Decisions

1. **Reuse the shared stack.** The Collector + OpenObserve setup moved from
   al-Idrisi into bayt-al-hikma (`infra/observability/`, 0.11.0), and Majid
   includes it from `infra/compose/docker-compose.observability.yml` (`make
   obs-up`). Apps speak OTLP to the Collector only, so moving to Prometheus,
   Tempo and Loki later is a Collector change (al-Idrisi's
   `design/observability.md` plans that step).
2. **SDK and helpers from bayt-al-hikma.** `@majid/telemetry` is a thin layer over
   `bayt-al-hikma/telemetry` (settings, lazy metrics, spans) and
   `/telemetry-node` (SDK start): `startServiceTelemetry`, a Fastify hook that
   opens a server span per request and records `http.server.request.duration`,
   and `traceHeaders`. Services export only when `OTEL_EXPORTER_OTLP_ENDPOINT` is
   set; otherwise every call is a no-op.
3. **Traces cross Kafka in the message headers.** The gateway opens a
   `telemetry.raw publish` span under the request span and puts its W3C
   `traceparent` on every message (`injectTraceContext`, new in bayt-al-hikma
   0.11.0). The writer starts a `telemetry.store` span under it for each traced
   message once its batch is in the database, with the asset key, event id and
   time, so a trace ends at the row. Outbox rows carry the trace of the request
   that changed the geofence or device, so `state.changes` continues it too.
4. **Metrics.** `majid.gateway.events` (accepted, rejected, unavailable),
   `majid.writer.events` (inserted, duplicate, dead_lettered),
   `majid.writer.batch.duration`, `majid.writer.consumer.lag`,
   `majid.outbox.published` and `http.server.request.duration` on the gateway and
   query API. Instrumented services: gateway, writer, query API, outbox relay.
5. **Logs.** TimescaleDB, Redis and Redpanda forward their container logs to the
   Collector through Docker's fluentd driver, named `majid-timescaledb` and so on.

## Consequences

- `tests/integration/trace.test.ts` checks the request, publish and store spans
  share one trace and chain parent to child, and that the row is stored.
  `npm run obs:smoke` (also a CI step) checks the same trace, both services'
  metrics and TimescaleDB's logs arrive in OpenObserve.
- Dashboards (added after plan 15): `infra/observability/dashboards/majid-overview.json`
  follows al-Idrisi's overview (gateway requests and p95 from SERVER spans, fixes
  stored, errors, database warnings and latest lines), imported and checked by
  `make obs-dashboards` with the importer shared in bayt-al-hikma 0.12.0. CI runs it
  after the smoke.
- Not yet: OpenObserve alerts, app logs (services still log to stdout with pino), and
  spans in the alert engine, live gateway and MQTT bridge.
