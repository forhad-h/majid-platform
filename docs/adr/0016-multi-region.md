# ADR 0016: Multi-region active-active and failover

Date: 2026-12-24 · Status: accepted

## Context

Plan 16: several regional stacks, cross-region topics with MirrorMaker 2 (or
Redpanda's equivalent), and health-checked failover with a recovery time under 60
seconds. Demo: stop a region; clients fail over and keep reporting within 60
seconds. No cloud account is available, so the regions run on one machine (and in
CI); the chart takes the same settings for real clusters.

## Decisions

1. **Every region takes writes.** Each region has its own Kafka, gateways and
   stores. Devices write to whichever region they are on; nothing waits for another
   region, so losing one never blocks the others.
2. **MirrorMaker 2 copies telemetry between regions.** Each region runs one
   MirrorMaker 2 (`--clusters <region>`) that pulls the other regions'
   `telemetry.raw` into its own Kafka as `<region>.telemetry.raw`. Only the exact
   topic name is copied, so copies never travel on. Redpanda's own replication
   across clusters is an Enterprise feature; MirrorMaker 2 works with Redpanda,
   MSK and Kafka alike. The config comes from `mirrorMaker2Properties` in
   `bayt-al-hikma/failover` (0.13.0), shared with the other platforms;
   `infra/compose/regions/mm2.properties` is generated from it and a unit test keeps
   it current.
3. **Which services read which topics.** With `MAJID_REGION` and `MAJID_REGIONS`
   set, the writer, the position cache and the analytics sink read the local topic
   and every copy (`telemetryTopics()`), so every region stores and shows the whole
   fleet. The alert engine reads only the local topic, so one fix raises its alerts
   once, in the region that took it. Vehicle state (decision 9) and geofence and
   device changes (decision 10) are shared.
4. **Duplicates are harmless.** A batch whose answer was lost just before a
   failover can be accepted by two regions (each keeps its own idempotency keys).
   Telemetry is stored once per (asset, time), so the copy is dropped on insert.
5. **Clients fail over, not DNS.** Edge agents take an ordered list of regional
   gateways (`EDGE_GATEWAY_URLS`). `EndpointPool` from `bayt-al-hikma/failover`
   health-checks each gateway's `/readyz` every 2 seconds over the device's mTLS
   identity, and a request that is refused, times out (5 s) or gets a 5xx marks the
   region down at once and goes to the next one. The agent returns to its preferred
   region after three passing checks. A health-checked DNS record (Route 53
   failover) is the layer for clients that can't do this; it is not built.
6. **A gateway cut off from its Kafka says so.** The producer reports "connected"
   while its brokers are gone, so the gateway probes a broker every 2 seconds
   (`GATEWAY_PROBE_MS`). Without an answer `/readyz` answers 503 and publishes are
   refused at once with 503, so devices move instead of waiting out producer
   retries.
7. **Demo and CI.** `infra/compose/docker-compose.regions.yml` runs three Redpanda
   brokers and three MirrorMaker 2 workers, with one Postgres and one Redis holding
   each region's own database to save memory. `scripts/regions/demo.ts` runs each
   region's gateway and writer on the host and one edge agent recording a fix every
   200 ms; it kills region a (broker, MirrorMaker 2, gateway and writer at once),
   measures how long until another region accepts a fix, restores region a and
   checks that every region stores every fix. CI runs it in the `regions` job and
   keeps `report.json`. First local run: failover in 454 ms, copies p50 7 ms and
   p99 490 ms, 295 of 295 fixes in all three regions about 6 s after the agent
   stopped, back on region a 10 s after its restore began.
8. **Chart.** `region.name` and `region.all` set the region variables for every
   service; `region.mirror` runs MirrorMaker 2 with the shared properties file
   (`deploy/helm/majid/values-region-example.yaml`).
9. **Vehicle state is shared (2026-12-30).** Each asset's vehicle state is an
   Automerge document (ADR 0012). When a merge adds changes from this region's
   own clients (a van's sync or a dispatcher's edit), `PgEdgeSync` writes those
   changes to the outbox for `vehicle.state` in the same transaction, keyed by
   asset; the outbox relay publishes them exactly once. MirrorMaker 2 copies
   `vehicle.state` with `telemetry.raw`, and each region's `state-mirror` service
   merges the other regions' copies (`remoteVehicleStateTopics()`) with
   `applyRemote`. Merging is idempotent, so a record delivered twice changes
   nothing, and a merged copy is never published again, so nothing loops; an edit
   made while a region is down reaches it from the copies kept in the other
   regions when it returns. Merged copies appear in `edge_sync_log` as
   `region:<name>`, so the replay tool still rebuilds the same document. The
   regions demo edits the van's state in region a before the outage and in region b
   during it, and checks that all three regions end with both edits. The chart runs
   it as `services.state-mirror` (off unless enabled, as in the region example).
10. **Geofences and devices are shared, last writer wins (2026-12-30).** Their
    changes already go through the outbox on `state.changes`; MirrorMaker 2 now
    copies that topic too, and the state mirror applies the other regions' copies
    (`PgGeofenceStore.applyRemote`, `PgDeviceRegistry.applyRemote`). Every change
    carries a version, the time it was made and the region that made it, and each
    region keeps the last version it made or applied per record in
    `entity_versions`. A copy is applied only when it is newer (`supersedes` from
    `bayt-al-hikma/failover` 0.20.0; a tie on time goes to the larger region name),
    so every region ends with the same record whatever order copies arrive in. A
    local change is given a version newer than any held for the record, so a clock
    behind another region's can't make it lose. A delete keeps its version as a
    tombstone, so a late copy of an older update can't bring the record back.
    Applied copies are not published again, and the audit log records them with
    `region:<name>` as the actor. The origin is taken from the topic the copy came
    on, not from the event. A device copy whose source and vehicle id belong to
    another device in this region is skipped and logged. The regions demo draws a
    geofence and registers a van in region a, renames the geofence and revokes the
    van in region b while a is down, and checks that all three regions agree.

## Consequences

- Recovery point: fixes a region accepted but had not yet copied out are safe on
  its disks and copied when it comes back; if its disks were lost too, those are
  lost (in the demo none were waiting when region a died; copies take under a
  second at p99). Edge agents keep their buffer until a gateway accepts, so a fix
  is only at risk after a region acknowledged it.
- A fix accepted by two regions is stored once in TimescaleDB and in ClickHouse's
  raw table (ReplacingMergeTree, after merges). Since 2026-12-29 the analytics sink
  drops a fix ClickHouse already holds before inserting, so the rollups count it once
  too (see ADR 0008's update).
- Schema ids mean the same schema in every region (since 2026-12-30). Each region
  runs its own registry, and the regions agree on an order (region a first locally,
  `region.schemaRegistries` in Helm). Since 2026-12-31 a new schema is registered
  at the first registry in the order that answers, so when region a is gone, even
  for good, region b takes over by itself. No vote is needed, because ids can't
  collide: each region registers only with ids from its own block (a: 1 to
  1,000,000, b: from 1,000,001, ...; `registerInBlock` in
  `bayt-al-hikma/schema-registry` 0.23.0), never with the registry's own next id,
  which would follow ids copied in from other blocks. Each region's state mirror
  copies every other region's subjects, versions, ids and compatibility levels
  every 10 seconds, so a schema b registered reaches a once it is back. A producer
  whose schema this region already holds keeps that id while an earlier region is
  down. Two regions cut off from each other that both register a new version
  of the same subject are settled since 2027-01-01 (`settle` in
  `bayt-al-hikma/schema-registry` 0.24.0). Each state mirror rewrites its copy to
  one history: the shared versions, then each region's additions in the regions'
  order. Every schema keeps its id, so records already written decode the same
  everywhere, and "latest" and compatibility checks agree again. Moved schemas
  are held under a parking subject while versions move, so their ids keep
  resolving. The three-region demo checks
  it: one telemetry id everywhere, a schema registered from region c going to a
  and reaching every region (about 2 s), versions registered apart in b and c
  settling everywhere (about 2 s), a gateway restarted in c while a is down,
  and a schema new while a is down registered in b (id 1000001), held by c at
  once and by a after it returns.
- Geofences and devices registered in one region reach the others, so a device no
  longer has to be registered in every region it may fail over to. Since
  2026-12-31 geofences merge field by field: each geofence keeps the version of the
  last change to its name, description, polygon, on/off switch and each alert rule
  (`entity_versions.field_versions`), a change carries those versions, and a region
  takes only the fields a copy changed more recently than it did
  (`mergeFieldVersions` in `bayt-al-hikma/failover` 0.22.0). So a rename in one
  region and a switch-off in another at the same time both survive; the same field
  changed in both goes to the later change (ties to the larger region name) in every
  region. A delete still wins over any change older than it. Devices stay last
  writer wins on the whole record (their changes are single fields anyway: a status,
  a rate limit). A revocation reaches the other regions within
  a second or so, then up to the registry cache's 30 seconds in their gateways.
  Vehicle state converges everywhere, usually
  within a second of the edit; two regions editing the same field at once end with
  one value in every region, and the other kept as a conflict (ADR 0012).
- The Terraform describes one region; three regions in AWS (MSK in each, Route 53
  failover) need the cloud account and were not built.

## Update, 2027-01-01: more than one region in Terraform

`deploy/terraform/aws` stays one region's stack, applied once per region with its
own state. The `vpc_cidr` and the new `peer_cidrs` give each region its own address
range and name the others'. Kafka and the schema registry port accept the others,
the two links that cross regions (MirrorMaker 2, and the state mirror and schema
registrations). `deploy/terraform/regions` is a separate state, applied after the
regions, that reads their states:
- it peers every pair of VPCs, with routes both ways;
- it associates each region's private zone with the other regions' VPCs;
- it refuses overlapping address ranges;
- it outputs each region's MirrorMaker 2 sources.

Three regions are written out, with one provider each, as the platform runs them;
a fourth adds a provider and its pairs. Peering suits three regions (three links).
Many more would call for a Transit Gateway. `terraform test` plans the links with
mocked providers in CI. Nothing is applied: that needs an AWS account.

## Update 2027-01-01: the registry's load balancer in the chart

Each region's schema registry is opened to the other regions by the chart
(`crossRegionRegistry`) instead of a Service written by hand: an internal NLB
that sends to the registry pods' own addresses with the callers' addresses kept,
`loadBalancerSourceRanges` set to the other regions' ranges, and a network policy
on the registry pods allowing the registry port from those ranges (and from the
NLB's subnets, for its health checks). The two checks are separate on purpose: a
load balancer opened by mistake still stops at the pods. The chart refuses the
Service without ranges. On kind the same Service is a NodePort, and the kind
demo calls it from containers outside the cluster: one in the allowed range reads
the subjects, one outside it gets no answer.

## Update 2027-01-01: any number of regions

Terraform gives no way to make providers from a list, so the three hand-written
providers capped the links at three regions. `deploy/terraform/regions` is now
applied once per region (`this_region`), with that region's provider only and a
state of its own, after the regions and last region first. Each region asks every
earlier region to peer and accepts every later region's request, which exists by
then; each side adds its own route (a route to a request not yet accepted is
inactive until it is) and shares its own private zone with every other VPC, since
Route 53 is global. A missing request stops the apply with the order to follow.
A new region goes at the end of the list: its stack, its links, then every
earlier region's links again. Peering still means one link per pair, fine for the
handful of regions a fleet like this needs; dozens would call for Transit
Gateways. `terraform test` plans five regions from the first, a middle and the
last region's side with a mocked provider. Nothing is applied.

## Update 2027-01-01: the production schema registry

Nothing installed the registry each region's services and state mirror use, so
`deploy/terraform/aws` now installs one in the data namespace from
`deploy/helm/schema-registry`: Redpanda's registry on three Redpanda nodes that
hold only the registry's `_schemas` topic, with three copies, acknowledging only
once on disk. Redpanda's because the platform relies on how it behaves: explicit
ids taken on import without a mode switch, an id it already holds refused, soft
then permanent deletes (ids per region and histories settling, above). Confluent's
registry needs IMPORT mode per subject for explicit ids, and the others weren't
tested; MSK has no registry. The nodes get a `redpanda.yaml` of their own: without
one, rpk starts in developer mode, which skips fsync. EKS also had no volume
driver, so Vault's Raft storage and these nodes could never get disks; the EBS CSI
add-on (through Pod Identity) and an encrypted gp3 default class fix both.

`scripts/registry-kind.sh` installs the chart on kind in CI and runs the
platform's registry calls against it (`scripts/registry-check.ts`, as region b of
two): the telemetry schema registered with an id from b's block while a is down, a
schema registered at a arriving with a's id, two copied versions keeping their ids,
two diverged histories settling on the same three versions; then, with one node
gone, every subject holds the same ids and a new schema still registers. A pod of
the majid namespace reaches the registry, one of another namespace doesn't.

## Update 2027-01-01: one public name for the gateway

Devices with `EDGE_GATEWAY_URLS` switch regions themselves; others know one
address. `deploy/terraform/regions` can now give the gateway one public name
(`public_dns`): each region's apply adds its own latency record for the name,
answering with that region's gateway load balancer, and a Route 53 health check
on the gateway's `/readyz`. A device gets the nearest region whose gateway can
publish; when a region's gateway can't reach Kafka (or the region is gone), three
failed checks 10 s apart take it out of the answers, and with a 30 s TTL devices
move within about a minute. It comes back by itself. Latency records rather than
Route 53's failover records, which allow only a primary and a secondary: with
health checks, latency records fail over across any number of regions, nearest
first. With every region failing, Route 53 answers with all of them.

Route 53's checkers can't present a device certificate to the gateway's mTLS
listener, so the gateway can serve `/healthz` and `/readyz` alone on a plain HTTP
port (`GATEWAY_HEALTH_PORT`, the chart's `services.ingest-gateway.healthPort`),
which the probes then use too: with mTLS on, the probes on the main port could
not pass. `terraform test` plans the record and check; nothing is applied.

## Update 2027-01-02: one id for a schema two subjects share

The production registry check found that a schema already registered under one
subject couldn't be registered under a second: the region's next id from its
block was refused, as Redpanda keeps one id per schema, and copying the second
subject to another region was refused too, since Redpanda won't take an id it
already uses again, even for the same schema. bayt-al-hikma 0.26.0 registers
such a schema with the id it already has, and 0.27.0 copies it by version alone,
which keeps that id. `scripts/registry-check.ts` now checks it against the
production registry on kind.
