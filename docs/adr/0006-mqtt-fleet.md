# ADR 0006: MQTT fleet ingestion and the simulated fleet

Date: 2026-12-22 · Status: accepted

## Context

Plan 06 adds the second way telemetry arrives: vehicles on MQTT, the protocol most
trackers and phones speak, next to the OpenSky poller and the HTTP gateway. It also
needs a fleet to test with, since real vehicles aren't available: 1,000 vans on the
map next to the aircraft.

## Decisions

1. **EMQX 5.8 as the broker.** It runs as one container in dev, supports MQTT 5
   shared subscriptions and persistent sessions, and scales to the millions of
   connections the README targets. Anonymous access in dev; device identity comes
   with plan 10 (mTLS).
2. **One topic per vehicle, id from the topic.** Vehicles publish to
   `fleet/<vehicle-id>/telemetry`, and the bridge sets `external_id` from the topic
   and `source` itself (`fleet-mqtt`); a payload that names another vehicle or a
   source is rejected. With broker ACLs (plan 10) a device can then only report for
   itself. The payload is a small JSON fix; a missing `ts` is stamped on arrival and
   the event id is `source:vehicle:ts`, so a redelivered fix is a duplicate the
   writer already ignores.
3. **A stateless bridge on a shared subscription.** `$share/majid-bridge/fleet/+/telemetry`
   spreads the fleet across however many bridges run. Each bridge batches (500
   messages or 25 ms) into one Kafka `sendBatch` with the idempotent producer,
   keyed per asset, encoded as v2 Protobuf (plan 05). Invalid messages go to
   `telemetry.dlq` with the reason, like the writer's.
4. **Acknowledge on receipt.** Holding each MQTT acknowledgement until Kafka has
   the message would make the bridge lossless across crashes, but MQTT.js handles
   incoming packets one at a time, so the bridge could never batch (measured under
   50 messages a second). So a fix is at risk only while it waits in a batch (at
   most 25 ms) if the bridge crashes; a failed Kafka send keeps and retries the
   batch, a clean stop flushes, and the broker's persistent session (up to 20,000
   queued messages) covers restarts. If end-to-end delivery becomes a requirement,
   EMQX's own Kafka data integration or a lower-level client can take over.
5. **A deterministic simulator on a street grid.** Vans drive the edges of a
   rotated grid of 200 m blocks (40 by 40 by default), mostly straight on, turning
   at junctions, slowing before them, with their own cruising speeds; a seeded
   generator makes runs repeat. The default centre is Zurich, inside the map's
   starting view and next to the replayed aircraft.

## Results

Locally (one bridge, one writer, one position cache): 1,000 vans at one fix a
second, 46,000 messages bridged and stored with none lost or dead-lettered, and all
1,000 vans in the query API within 3 seconds of the simulator starting.

## Consequences

- `make up` starts EMQX too; its dashboard is on :18083 (admin / majid-dev).
- Real devices need authentication and topic ACLs before this is exposed (plan 10).
- Plan 07 can drive load through MQTT with the simulator as well as through the
  gateway.
