# ADR 0005: Protobuf telemetry on the schema registry

Date: 2026-12-22 · Status: accepted

## Context

Plan 05 moves `telemetry.raw` from JSON (v1) to Protobuf (v2) registered in
Redpanda's schema registry with backward compatibility, without a flag day: the
writer must read both while producers switch. The telemetry event is also the
shared position event that al-Idrisi and Nizam al-Mulk exchange, so its v2 schema
should not live only in this repo.

## Decisions

1. **The schema lives in the shared package.** `bayt-al-hikma` 0.2.0 holds
   `spec/position-event.v2.proto` (package `bayt.position.v2`), the codec
   (`encodePositionEventV2` / `decodePositionEventV2`) and a schema registry client
   with the registry wire format (`bayt-al-hikma/schema-registry`). Ibn Majid keeps
   the subject, the topic and the producer wiring.
2. **Same fields, same in-memory type.** v2 carries v1's fields; decoding returns
   the v1 `PositionEvent` and runs the same validator, so the writer, the position
   cache and the DLQ path did not change. The timestamp is `int64 ts_unix_ms` (UTC,
   milliseconds), optional values use proto3 `optional` so "absent" survives, and
   `asset_metadata` travels as JSON text. A v2 fix is under half its JSON size (112 bytes against 250 for a typical aircraft).
3. **Registry wire format, told apart by the first byte.** v2 values are framed
   (magic byte 0, 4-byte schema id, message index 0); v1 values are JSON objects and
   start with `{`. `decodeTelemetryMessage` reads either. The schema id isn't looked
   up: every version the registry accepts under BACKWARD is readable by this
   decoder's schema, and an unknown message index goes to the DLQ.
4. **Subject `telemetry.raw-value`, BACKWARD.** Each producer pins the level and
   registers the schema at startup (re-registering returns the same id);
   `make schema` / `npm run schema:register` does the same by hand and in CI. Under
   BACKWARD, consumers upgrade before producers. Redpanda rejects changing a field's
   type or renaming the message, and accepts added optional fields; it also accepts
   removing a field, so the `.proto` header asks that removed numbers stay reserved.
5. **Producers default to Protobuf.** `TELEMETRY_ENCODING=json` keeps v1 for a
   producer that must, and the gateway's HTTP API still takes JSON from devices.

## Consequences

- A producer can't start without the registry when it produces Protobuf.
- The e2e map test produces v1 JSON directly while the adapter produces v2, so CI
  covers mixed traffic on one topic.
- Go or Python consumers can decode with the `.proto` from the shared package's
  `spec/` at a pinned tag.
