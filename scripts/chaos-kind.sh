#!/usr/bin/env bash
# Plan 17 on Kubernetes: installs Chaos Mesh on the kind cluster that
# scripts/kind-demo.sh set up, then runs two experiments from deploy/chaos against
# the running release, each with pass/fail checks:
#
#   writer-kill        the telemetry writer is killed under load: every accepted fix
#                      is stored, and the writer is back within 60 s
#   broker-partition   the gateway loses Kafka for 30 s: /readyz reports it, publishes
#                      are refused at once (so devices fail over), and service is
#                      back within 60 s of the partition ending
#
# Writes .tmp/chaos-kind/report.md (and the GitHub job summary in CI). Needs kind,
# helm and kubectl, and the release from kind-demo.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=${KIND_CLUSTER:-majid}
RELEASE=majid # the experiments select app.kubernetes.io/instance=majid
# The chart version CI passed with; CHAOS_MESH_VERSION= (empty) takes the newest.
CHAOS_MESH_VERSION=${CHAOS_MESH_VERSION-2.8.10}
OUT=.tmp/chaos-kind
mkdir -p "$OUT"
kubectl config use-context "kind-$CLUSTER" >/dev/null

now_ms() { date +%s%3N; }
rows=()
failed=0
record() { # scenario check ok detail
  local mark=pass
  [[ "$3" == 1 ]] || { mark=fail; failed=1; }
  rows+=("| $1 | $2 | $4 | $mark |")
  echo "chaos-kind: $mark: $1: $2 ($4)"
}

helm repo add chaos-mesh https://charts.chaos-mesh.org >/dev/null
helm upgrade --install chaos-mesh chaos-mesh/chaos-mesh ${CHAOS_MESH_VERSION:+--version "$CHAOS_MESH_VERSION"} \
  -n chaos-mesh --create-namespace \
  --set chaosDaemon.runtime=containerd --set chaosDaemon.socketPath=/run/containerd/containerd.sock \
  --set dashboard.create=false --wait --timeout 10m
CHAOS_MESH_VERSION=$(helm list -n chaos-mesh -o json | sed -n 's/.*"app_version":"\([^"]*\)".*/\1/p')
echo "chaos-kind: Chaos Mesh $CHAOS_MESH_VERSION installed"

# Every experiment in deploy/chaos is accepted by the Chaos Mesh API (CRDs and webhooks).
kubectl create namespace majid --dry-run=client -o yaml | kubectl apply -f - >/dev/null
for f in deploy/chaos/*.yaml; do kubectl apply --dry-run=server -f "$f" >/dev/null; done
record "all experiments" "accepted by the Chaos Mesh API" 1 "$(ls deploy/chaos/*.yaml | wc -l) files"

kubectl port-forward "svc/$RELEASE-ingest-gateway" 28080:8080 >/dev/null 2>&1 &
pf1=$!
kubectl port-forward "svc/$RELEASE-query-api" 28090:8090 >/dev/null 2>&1 &
pf2=$!
trap 'kill $pf1 $pf2 2>/dev/null || true; kubectl delete -f deploy/chaos/broker-partition.yaml -f deploy/chaos/writer-kill.yaml --ignore-not-found >/dev/null 2>&1 || true' EXIT
sleep 3

post() { # external_id seconds_ago -> prints the HTTP status
  local ts
  ts=$(date -u -d "@$(($(date +%s) - $2))" +%Y-%m-%dT%H:%M:%SZ)
  curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST localhost:28080/v1/telemetry \
    -H 'content-type: application/json' -H "idempotency-key: $1-$2" \
    -d "{\"source\":\"chaos-kind\",\"external_id\":\"$1\",\"asset_type\":\"vehicle\",\"ts\":\"$ts\",\"lat\":47.37,\"lon\":8.54}" || echo 000
}
stored() { # external_id -> fixes stored in the last hour
  curl -fsS --max-time 10 "localhost:28090/v1/assets/chaos-kind:$1/history?limit=5000" 2>/dev/null | sed -n 's/.*"count":\([0-9]*\).*/\1/p' || true
}

# --- writer-kill: 60 fixes, one every half second; the writer is killed after 10.
van=van-w-$(date +%s)
accepted=0
for i in $(seq 1 60); do
  if [[ $i == 10 ]]; then
    kubectl apply -f deploy/chaos/writer-kill.yaml >/dev/null
    kill_at=$(now_ms)
  fi
  [[ "$(post "$van" $((1200 - i)))" == 202 ]] && accepted=$((accepted + 1))
  sleep 0.5
done
ready=0
if kubectl rollout status "deploy/$RELEASE-telemetry-writer" --timeout=60s >/dev/null 2>&1; then ready=1; fi
writer_back_ms=$(($(now_ms) - kill_at))
n=0
for _ in $(seq 1 60); do
  n=$(stored "$van")
  [[ "${n:-0}" -ge "$accepted" ]] && break
  sleep 2
done
all_stored_ms=$(($(now_ms) - kill_at))
kubectl delete -f deploy/chaos/writer-kill.yaml --ignore-not-found >/dev/null
record writer-kill "every accepted fix stored" "$([[ "${n:-0}" == "$accepted" && $accepted -gt 0 ]] && echo 1 || echo 0)" "${n:-0} of $accepted accepted"
record writer-kill "writer back and caught up within 60 s" "$([[ $ready == 1 && $all_stored_ms -lt 60000 ]] && echo 1 || echo 0)" "all stored ${all_stored_ms} ms after the kill"

# --- broker-partition: the gateway loses Kafka for 30 s.
van=van-p-$(date +%s)
[[ "$(post "$van" 900)" == 202 ]] || echo "chaos-kind: warning: a fix before the partition was not accepted"
kubectl apply -f deploy/chaos/broker-partition.yaml >/dev/null
cut_at=$(now_ms)
detected=""
while (($(now_ms) - cut_at < 30000)); do
  if [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 localhost:28080/readyz || echo 000)" == 503 ]]; then
    detected=$(($(now_ms) - cut_at))
    break
  fi
  sleep 0.5
done
record broker-partition "/readyz reports the lost broker within 15 s" "$([[ -n "$detected" && $detected -lt 15000 ]] && echo 1 || echo 0)" "${detected:-never} ms"
t=$(now_ms)
code=$(post "$van" 800)
refused_ms=$(($(now_ms) - t))
record broker-partition "publish refused at once with 503" "$([[ $code == 503 && $refused_ms -lt 3000 ]] && echo 1 || echo 0)" "$code in ${refused_ms} ms"
# Chaos Mesh lifts the partition after 30 s.
back=""
while (($(now_ms) - cut_at < 90000)); do
  if (($(now_ms) - cut_at > 30000)) && [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 localhost:28080/readyz || echo 000)" == 200 ]]; then
    back=$(($(now_ms) - cut_at - 30000))
    break
  fi
  sleep 0.5
done
kubectl delete -f deploy/chaos/broker-partition.yaml --ignore-not-found >/dev/null
record broker-partition "ready again within 60 s of the partition ending" "$([[ -n "$back" && $back -lt 60000 ]] && echo 1 || echo 0)" "${back:-never} ms"
code=$(post "$van" 700)
n=0
for _ in $(seq 1 30); do
  n=$(stored "$van")
  [[ "${n:-0}" -ge 2 ]] && break
  sleep 2
done
record broker-partition "fixes before and after the partition stored" "$([[ $code == 202 && "${n:-0}" == 2 ]] && echo 1 || echo 0)" "publish $code, ${n:-0} of 2 stored"

{
  echo "# Chaos Mesh on kind: $([[ $failed == 0 ]] && echo "all checks passed" || echo FAILED)"
  echo
  echo "Chaos Mesh $CHAOS_MESH_VERSION on the kind cluster, against the release from scripts/kind-demo.sh (one region)."
  echo
  echo "| Experiment | Check | Measured | Result |"
  echo "| --- | --- | --- | --- |"
  printf '%s\n' "${rows[@]}"
} >"$OUT/report.md"
cat "$OUT/report.md"
[[ -n "${GITHUB_STEP_SUMMARY:-}" ]] && cat "$OUT/report.md" >>"$GITHUB_STEP_SUMMARY"
exit $failed
