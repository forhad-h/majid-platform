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
   connections the README targets. Anonymous access at first; device sign-in came
   later (see the update below).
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
- Real devices sign in with a device certificate (update below).
- Plan 07 can drive load through MQTT with the simulator as well as through the
  gateway.

## Update (December 2026): device sign-in over MQTT

The broker no longer takes anonymous clients.

- **Vehicles** connect to EMQX's mTLS listener (8883) with a certificate from the
  device CA (the same CA and `scripts/dev-pki.sh` as the HTTP gateway's mTLS). The
  certificate's name becomes the MQTT username (`peer_cert_as_username = cn`).
- **Services** (the bridge, the simulator) log in on the internal listener (1883)
  with a password from `MQTT_SERVICE_USERS` (`name:password:role`, roles
  `superuser` and `publisher`). The production image refuses to start without
  `MQTT_SERVICE_USERS` and `MQTT_PASSWORD`, because the dev logins are in this
  repository.
- **EMQX asks the bridge.** Its HTTP authentication and authorization backends post
  to the bridge's sign-in server (`MQTT_AUTH_PORT`, 8096: `/mqtt/authn`,
  `/mqtt/authz`), which reads the same device registry as the gateway
  (`@majid/devices`, moved out of the gateway for this). A device may connect only
  while it is registered and active, and may publish only to
  `fleet/<its external id>/telemetry`; nothing else matches, and EMQX denies what
  doesn't match (`no_match = deny`). Anything the server can't parse is a deny.
- Serving sign-in from the bridge keeps the registry in one process family and
  needs no second service; the broker's decisions cache for 10 s.

Gaps: a revoked device keeps an open connection until it reconnects (its
publishes stop within the 10 s cache, since each topic check reads the registry
again); the certificate's fingerprint isn't compared with the registry's pin over
MQTT (the HTTP gateway does that); fixes over MQTT aren't checked against the
device's signing key; the Helm chart's in-cluster EMQX has the sign-in calls but
no mTLS listener (production brings its own EMQX: point it at
`http://<release>-mqtt-bridge:8096/mqtt/authn` and `/authz`). At start the bridge
retries its own login for up to 60 s while EMQX reconnects to the sign-in server.

## Update, 2026-12-29: a revoked device is disconnected

A revoked device couldn't sign in again, and the broker re-checked its topic within
10 s (the authorization cache), but its open connection stayed. The bridge now runs
a revocation watch: every `MQTT_REVOKE_CHECK_MS` (5 s) it reads the registry for
devices that stopped being active since its last look (and, on start, over the last
day, for revocations while it was down), asks EMQX's REST API for each one's
connections and closes them. Each disconnection goes into the audit log as
`device.disconnected` by `service:mqtt-bridge`, with the client ids. Several bridge
replicas may close the same connection; the second finds it gone.

The REST API takes an API key with the administrator role: `MQTT_ADMIN_URL`,
`MQTT_ADMIN_KEY` and `MQTT_ADMIN_SECRET`. The dev broker loads its key from
`infra/emqx/dev-api-keys.txt` (public, dev only), and the bridge uses it by default
outside production; in production the watch is off until `MQTT_ADMIN_URL` is set,
and then the key and secret must be too. The Helm chart wires the watch to its
in-cluster broker (see ADR 0014's update of 2026-12-30).

The integration test connects a device over mTLS, revokes it, and checks that the
watch closes its connection, logs it, and that it can't come back.

## Update, 2026-12-30: the gateway's checks on MQTT fixes

Fixes over MQTT now get the same checks as at the HTTP gateway (ADR 0009, 0010):

- **Pinned certificates.** EMQX sends the client certificate (`${cert_pem}`) with
  the sign-in call. A device registered with `--pin` signs in only with that exact
  certificate (its SHA-256 fingerprint), not any other the device CA signed with the
  same name. Without the certificate in the call a pinned device is refused, so a
  broker set up without it fails closed. Pins compare without colons or case.
- **Signatures.** A device with a public key must sign every fix. The topic names
  the vehicle, so the bridge looks the device up by its source and external id and
  verifies the signature with bayt-al-hikma's signing, over the event as the bridge
  forms it (`source`, `external_id` from the topic, `asset_type` default `vehicle`,
  `event_id` sent or `<source>:<id>:<ts ms>`). An unsigned or forged fix goes to
  `telemetry.dlq` with the reason.
- **Revoked devices.** Fixes on a revoked device's topic are refused, whoever
  published them (a service login can publish to any vehicle's topic).

Vehicles that aren't registered pass unchecked (the dev simulator's fleet); on the
device listener only registered devices connect. A fix waits for its check before
it is sent, so the order stays as received; while the registry can't be read the
check retries for 30 s, then the fix goes to the dead-letter topic, from where it can
be replayed.


## Update, 2027-01-02: the production broker

Production gets its own broker: `deploy/helm/emqx`, a cluster of three EMQX 5.8.6
core nodes in the data namespace, which `deploy/terraform/aws` installs
(`emqx.tf`). The nodes find each other through the SRV records of a headless
Service and keep their data on gp3 disks. The settings are the dev broker's: no
anonymous clients, sign-in and publishing checked by the MQTT bridge over HTTP, the
certificate's common name as the user name. The broker's REST API key, the nodes'
shared cluster secret and the dashboard's admin password are random values that
Terraform puts in the `emqx-secrets` Secret. The dashboard never keeps its default
password.

- **Who reaches what.** The platform reaches MQTT with a password on
  `emqx.data.svc:1883` (the prod overlay's `external.mqttUrl`) and the REST API on
  18083, where the bridge disconnects revoked devices (`MQTT_ADMIN_URL`; the key
  and secret come from Vault). A network policy lets only the majid namespace in
  on those two ports.
- **Vehicles.** With `mqtt_device_tls` (the device CA, the broker's certificate and
  key), the device listener (8883) sits behind an internet-facing NLB that passes
  TLS through, as the gateway's does (ADR 0009). EMQX checks the device
  certificate itself, and the load balancer checks each node with a TCP
  connection. `deploy/terraform/regions` can give the brokers one public name with
  latency records and TCP health checks (`mqtt_public_dns`).
- **Losing a node.** A vehicle on the lost node reconnects through the load
  balancer to another node, and the node rejoins the cluster when it comes back.
  The disruption budget keeps two of three nodes up through drains.

CI runs this on kind (`scripts/emqx-kind.sh`):
- the three nodes form one cluster, and the platform runs in its own namespace on it;
- a registered device connects from outside the cluster and its fix reaches the
  query API;
- an unregistered certificate, and a client without one, are refused;
- the node holding the device's connection is deleted: the device reconnects, its
  next fix gets through, and the node rejoins;
- a device revoked while connected is disconnected and stays out;
- a pod in another namespace can't reach MQTT.

Not tried on AWS: the NLB's TCP health checks against EMQX's TLS listener, and
the Route 53 TCP checks.
