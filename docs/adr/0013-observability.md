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
- Alerts (December 2026): five rules in `infra/observability/alerts/`, imported
  with the importer shared in bayt-al-hikma 0.14.0 (`make obs-alerts`):
  service errors (10 failed spans in 5 minutes), a slow gateway (p95 over 500 ms
  across at least 20 requests), writer lag (a batch over 50,000 messages behind),
  dead letters (10 in 15 minutes) and database errors (an ERROR, FATAL or PANIC
  line from TimescaleDB, Redis or Redpanda). OpenObserve counts the rows a SQL
  alert returns, so each condition is in its query. They notify one webhook
  (`majid-alerts`, `OBS_ALERT_WEBHOOK_URL`); in development that is
  `make obs-alerts-listen` on the host. CI imports them, sends each one to the
  receiver, and makes TimescaleDB log an error to see "majid-database-errors"
  fire on its own schedule (`npm run obs:alert-check`).
- Not yet: app logs (services still log to stdout with pino), so no alert on
  them; spans in the alert engine, live gateway and MQTT bridge; and a production
  webhook (a paging or chat URL is the team's choice).

## Update, 2026-12-30: application logs and alerts on them

The services' own logs went only to stdout, so no alert could watch them. Every
service now logs through `serviceLogger(name)` in `@majid/telemetry`: pino JSON on
stdout as before, and with `OTEL_EXPORTER_OTLP_ENDPOINT` set the same lines to the
Collector as OTLP logs, as `majid-<name>` (bayt-al-hikma 0.19.0's `OtlpLogStream`,
no logs SDK or new package). Each line carries the active span's `trace_id` and
`span_id`, so a log line leads to its trace. The Fastify services take the same
logger. Lines are batched and the queue is bounded; a failed send is dropped after
one retry, and stdout keeps every line.

Three alerts read them (imported with the shared importer, `make obs-alerts`):

- `majid-app-errors`: a service logged 5 or more ERROR or FATAL lines in 5 minutes.
- `majid-mqtt-sign-ins-refused`: the bridge refused 20 or more device sign-ins in
  5 minutes (a revoked device retrying, a certificate that doesn't match its pin, or
  probing).
- `majid-mqtt-fixes-refused`: the bridge refused 10 or more fixes in 15 minutes for
  failing the device checks (signature, revoked device); they are in `telemetry.dlq`.

`npm run obs:smoke` checks that the gateway's own log lines arrive (one on the fix's
trace), which also gives the logs stream its `severity` field before the alerts are
imported. `npm run obs:alert-check` now fires two rules end to end: a TimescaleDB error line
fires `majid-database-errors`, and six ERROR lines from a service's logger fire
`majid-app-errors`. A production webhook for the alerts is still to be set up.

