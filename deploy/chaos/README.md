# Chaos experiments (plan 17)

Chaos Mesh experiments for a cluster running the chart. Install Chaos Mesh
(`helm install chaos-mesh chaos-mesh/chaos-mesh -n chaos-mesh --create-namespace`;
on kind add `--set chaosDaemon.runtime=containerd --set chaosDaemon.socketPath=/run/containerd/containerd.sock`),
then `kubectl apply -f` an experiment.

| Experiment | Fault | Expected | Where it runs |
| --- | --- | --- | --- |
| `broker-partition.yaml` | gateway cut off from Kafka for 30 s | `/readyz` 503 and publishes refused at once; back within seconds | CI, on kind (`scripts/chaos-kind.sh`) |
| `writer-kill.yaml` | telemetry writer killed under load | new pod; every accepted fix stored once | CI, on kind |
| `region-failover.yaml` | every pod in one region fails for 2 min | devices move region; the region catches up after | a real multi-region install |
| `network-partition.yaml` | a region's MirrorMaker 2 cut off from the others for 2 min | writes continue everywhere; copies catch up | a real multi-region install |

Region failover and network partition need several regions, which CI does not
have as clusters. `scripts/chaos/suite.ts` (`make regions-up chaos`) runs those
faults, plus a frozen broker and gateway and writer crashes, on three local regions
with pass/fail checks on data loss and recovery time.
