# ADR 0001: Phase 1 foundations

Date: 2026-12-18 · Status: accepted

## Context

The repository started as a design spec. Phase 1 needs a working ingestion path
quickly, and the spec leaves several choices open (Fastify or Go, JSON or
Protobuf, where H3 is computed).

## Decisions

1. **One language for Phase 1: TypeScript on Node 22**, in an npm-workspaces
   monorepo. The gateway uses Fastify (the README's first option). Services run with
   `tsx`, so there is no build step in development. A Go or Rust service can join
   later where the load test shows Node is the bottleneck.
2. **Redpanda for the Kafka API in development.** It is a single binary with a
   built-in schema registry. Services use the plain Kafka protocol (kafkajs), so
   Apache Kafka works too.
3. **JSON events (v1) on `telemetry.raw`, validated with zod**, keyed by
   `source:external_id` so each asset's fixes stay ordered on one partition.
   Protobuf with the schema registry follows in plan 05.
4. **H3 is computed in the writer with h3-js** at resolution 8 (configurable) and
   stored as BIGINT. This equals `h3_lat_lng_to_cell(...)::bigint` from h3-pg; the
   integration test checks that, so SQL can use the column directly.
5. **At-least-once consumption made idempotent in the database.** The writer commits
   offsets after the transaction commits, and `telemetry` is unique on
   `(asset_id, ts)` with `ON CONFLICT DO NOTHING`. This differs from the README's
   non-unique index on purpose.
6. **Idempotency at the gateway** via an `Idempotency-Key` header with a 24-hour
   in-memory store; same key and body returns the first response, same key with a
   different body is refused (422). Redis replaces the store in plan 10.

## Consequences

- Two fixes for one asset with the same timestamp keep only the first.
- The idempotency store is per gateway instance until plan 10.
- The writer's asset cache can miss a metadata change for a cached asset; callsign
  changes are handled.
