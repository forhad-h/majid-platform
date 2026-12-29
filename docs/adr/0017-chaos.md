# ADR 0017: Chaos scenarios

Date: 2026-12-24 · Status: accepted

## Context

Plan 17: Chaos Mesh experiments for broker partition, region failover and network
partition, with pass/fail checks on data loss and recovery time; the suite runs
green and its report is published. CI has one Kubernetes cluster (kind) and no
cloud account, so the multi-region faults can't run as Chaos Mesh experiments
there.

## Decisions

1. **Two suites, the same faults.** `deploy/chaos` holds Chaos Mesh experiments for
   a cluster running the chart: broker partition and writer kill (run on kind in
   CI by `scripts/chaos-kind.sh`), region failover and network partition (for a
   real multi-region install; CI checks Chaos Mesh accepts them). The multi-region
   faults run in `scripts/chaos/suite.ts` on the three local regions from plan 16,
   injected with Docker: `docker pause` freezes a broker (connections hang, the
   hardest case for clients), `docker kill` takes a region down, taking a region's
   broker and MirrorMaker 2 off the `wan` network cuts it off from the others while
   its clients still reach it, and SIGKILL crashes a gateway or writer.
2. **Five scenarios, each under load.** Real edge agents (the services/edge-agent
   classes) record a signed fix every 200 ms. broker-partition (region a's broker
   frozen 20 s), region-failover (region c killed, restored after 20 s),
   network-partition (region a cut off 30 s), gateway-crash (region b's gateway
   SIGKILLed, back after 15 s) and writer-crash (region c's writer SIGKILLed, back
   after 15 s).
3. **Pass means no loss and recovery within 60 s.** Every region must end with
   every fix every agent recorded, and the agents' buffers empty. Failover
   scenarios must have another region accept fixes within 60 s and the agent return
   to its preferred region; the network partition must see no client fail over and
   the regions catch up within 60 s of the heal; the writer crash must catch up
   within 60 s and store nothing twice. The report (`.tmp/chaos/report.md` and
   `.json`) goes to the CI job summary and an artifact, with the Chaos Mesh report
   from kind beside it.
4. **The suite found a real fault, and MirrorMaker 2 now recovers from it.** After
   region a's broker froze for 20 s and came back, region a's MirrorMaker 2
   sometimes stayed stuck ("failed to properly shut down, has become
   unresponsive"), so no copies from b and c reached region a: in two of three runs
   region a ended about 140 fixes short while b and c had them all. MirrorMaker 2
   keeps its own state in the region's Kafka, which is what froze.
   `deploy/helm/majid/files/mirror-live.sh` is a liveness check: it fails when the
   copies of every other region's MirrorMaker 2 heartbeats (`<region>.heartbeats`)
   have stopped growing since the last check, about 30 s with two failures 15 s
   apart. One region down stalls only its own copy, so that alone never fails it.
   The chart runs it as the MirrorMaker 2 liveness probe; locally it is the
   container health check, and the harness restarts an unhealthy MirrorMaker 2 the
   way Kubernetes would. With it, the scenario passes: the stuck MirrorMaker 2 was
   restarted about 40 s after the broker came back and region a caught up. The
   report lists every restart.
5. **kind experiments.** On kind, writer-kill posts 60 fixes while Chaos Mesh
   kills the writer and checks every accepted fix is stored; broker-partition cuts
   the gateway off from Redpanda for 30 s and checks `/readyz` reports it,
   publishes are refused at once with 503 (so devices fail over) and the gateway is
   ready again within 60 s, with fixes before and after stored. First CI run
   (Chaos Mesh 2.8.10, now pinned): 60 of 60 fixes stored across the writer kill;
   the lost broker reported after 2.6 s, publishes refused in 20 ms, ready again
   24 s after the partition ended.

## Consequences

- Region failover and network partition have not run as Chaos Mesh experiments on
  real clusters; they need the multi-region install that waits on a cloud account.
- Until the liveness check fires, a region behind a stuck MirrorMaker 2 serves an
  incomplete fleet for up to about a minute; nothing is lost, the copies wait in
  the other regions.
- Faults not covered: disk loss in a region (copies not yet made are lost; see ADR
  0016), clock skew, slow networks rather than cut ones, a lost Postgres or Redis.

## Update, 2026-12-29: the fix lost in a region failover

Twice in CI (the chaos suite's region failover, and once the regions demo) the
killed region came back one fix short: the other two regions held it, so the
region's gateway had accepted it and MirrorMaker 2 had copied it out, yet the
region's own writer never stored it. The cause is Redpanda's dev-container mode,
which turns on write caching (`write_caching_default: true`): a produce with
`acks=all` is acknowledged once the broker holds it in memory, before it reaches
disk. Killing the broker drops whatever it had acknowledged since its last flush
(at most about 100 ms of fixes, which is why it was one fix and only sometimes).
Measured directly: 2,000 messages produced with `acks=all`, broker killed at once,
restarted: 0 left with write caching on, all 2,000 with it off.

So the dev, regions and in-cluster dev brokers now set
`redpanda.write_caching_default=false`, as production brokers have it (MSK and
Redpanda in production mode acknowledge only what is written), and the regions
demo's and the chaos suite's reports name any fix a region is missing, with the
region that accepted it and when, so a future loss shows its cause at once
(`missingFixes` in `scripts/regions/harness.ts`).
