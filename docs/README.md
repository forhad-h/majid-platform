# Documentation

- [Production deployment guide](deployment-guide.md): from this repository to AWS,
  one region or several, with checks and a runbook.
- [Build roadmap](../design/build-roadmap.md): the plans and where each stands.
- [Original specification](../design/spec.md): the problem, use cases, stack,
  architecture and schema the platform was built from.

## Reports

| Report | Result |
| --- | --- |
| [Load test baseline, 2026-12-23](load-tests/2026-12-23-baseline.md) | about 60,000 events/s stored on one 4-CPU machine (target 100,000) |
| [Geospatial query benchmark](benchmarks/04-geo-queries.md) | 5 km radius over 100K assets, p99 about 20 ms |
| [Chaos report, 2026-12-24](chaos-reports/2026-12-24.md) | five multi-region faults and two Chaos Mesh experiments, no fix lost |

CI reruns the load test (short), the benchmark, the regions demo and both chaos
suites on every pull request; each job's summary has that run's numbers.

## Decisions (ADRs)

| ADR | Decision |
| --- | --- |
| [0001](adr/0001-phase-1-foundations.md) | Phase 1 foundations |
| [0002](adr/0002-live-map.md) | The first live map |
| [0003](adr/0003-position-cache-and-push.md) | Current-position cache and WebSocket push |
| [0004](adr/0004-geospatial-queries.md) | Geospatial queries and the shared package |
| [0005](adr/0005-protobuf-contracts.md) | Protobuf telemetry on the schema registry |
| [0006](adr/0006-mqtt-fleet.md) | MQTT fleet ingestion and the simulated fleet |
| [0007](adr/0007-geofences-and-alerts.md) | Geofences and real-time alerts |
| [0008](adr/0008-retention-and-analytics.md) | Retention, compression and the analytics store |
| [0009](adr/0009-gateway-hardening.md) | Gateway hardening: device certificates, shared idempotency, rate limits |
| [0010](adr/0010-edge-agent.md) | Edge agent with store-and-forward and signed fixes |
| [0011](adr/0011-exactly-once-outbox.md) | Exactly-once state changes through a transactional outbox |
| [0012](adr/0012-edge-state-sync.md) | Edge asset state as Automerge documents |
| [0013](adr/0013-observability.md) | Observability on the shared Collector and OpenObserve |
| [0014](adr/0014-kubernetes.md) | Kubernetes, infrastructure as code and GitOps |
| [0015](adr/0015-device-audit-log.md) | A tamper-evident audit log of device changes |
| [0016](adr/0016-multi-region.md) | Multi-region active-active and failover |
| [0017](adr/0017-chaos.md) | Chaos scenarios |
