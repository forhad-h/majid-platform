#!/usr/bin/env bash
# Plan 15 demo: `helm install` brings the platform up on a local kind cluster, then
# one fix goes in through the gateway and comes back out of the query API.
#
#   scripts/kind-demo.sh          (SKIP_BUILD=1 to reuse images already built)
#
# Needs docker, kind, helm and kubectl. Exits non-zero, with the reason, on failure.
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=${KIND_CLUSTER:-majid}
RELEASE=${RELEASE:-majid}
TAG=${IMAGE_TAG:-dev}

fail() { echo "kind demo: FAIL: $*" >&2; kubectl get pods -o wide >&2 || true; exit 1; }
ok() { echo "kind demo: ok: $*"; }

kind get clusters | grep -qx "$CLUSTER" || kind create cluster --name "$CLUSTER" --config deploy/kind/cluster.yaml
kubectl config use-context "kind-$CLUSTER" >/dev/null

if [[ "${SKIP_BUILD:-}" != "1" ]]; then
  docker build -t "majid-services:$TAG" .
  docker build -f deploy/docker/web.Dockerfile -t "majid-web:$TAG" .
fi
kind load docker-image --name "$CLUSTER" "majid-services:$TAG" "majid-web:$TAG"
ok "images loaded"

helm upgrade --install "$RELEASE" deploy/helm/majid \
  --set image.tag="$TAG" --set webImage.tag="$TAG" \
  --set web.oidc.issuer=https://sso.example.test/realms/majid \
  --wait --wait-for-jobs --timeout 15m || fail "helm install did not become ready"
ok "helm install: $(kubectl get deploy -l app.kubernetes.io/instance="$RELEASE" --no-headers | wc -l) deployments ready"

# Network policies: a pod outside the release can't reach the database; one of the
# release's pods can. (The gateway, query API and map answering here shows the
# public services stay reachable.)
tcp_probe() { # name labels [host port] -> exit code of a TCP connect (default: the database) from a new pod
  kubectl run "$1" --image="majid-services:$TAG" --image-pull-policy=IfNotPresent --restart=Never --rm -i --quiet \
    ${2:+--labels="$2"} --command -- node -e "
      // Wait before connecting: the CNI's policy controller has to learn a new pod
      // first, and until it does a brand-new pod's outbound traffic isn't checked.
      setTimeout(() => {
        const s = require('net').connect(${4:-5432}, '${3:-$RELEASE-timescaledb}');
        s.setTimeout(4000, () => process.exit(2));
        s.on('connect', () => process.exit(0));
        s.on('error', () => process.exit(1));
      }, 5000);" >/dev/null 2>&1
}
network_policy_check() {
  local insider="app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/name=np-probe"
  if tcp_probe np-outsider ""; then fail "a pod outside the release reached the database (network policies not enforced?)"; fi
  tcp_probe np-insider "$insider" || fail "a pod of the release could not reach the database"
  ok "network policies: only the release's own pods reach the database"

  # Egress: a server outside the release, which an outside pod reaches and the
  # release's pods don't (they reach only the release, DNS and listed hosts).
  kubectl run np-target --image="majid-services:$TAG" --image-pull-policy=IfNotPresent --restart=Never --port=8099 \
    --command -- node -e "require('net').createServer((c) => c.end()).listen(8099)" >/dev/null
  kubectl expose pod np-target --port=8099 >/dev/null
  kubectl wait --for=condition=Ready pod/np-target --timeout=60s >/dev/null || fail "the egress target did not start"
  tcp_probe np-outside-out "" np-target 8099 || fail "a pod outside the release could not reach the egress target"
  if tcp_probe np-inside-out "$insider" np-target 8099; then fail "a pod of the release reached a server outside the release (egress not limited)"; fi
  kubectl delete pod/np-target service/np-target --wait=false >/dev/null
  ok "network policies: the release's pods reach nothing outside it but DNS"
}

kubectl port-forward "svc/$RELEASE-ingest-gateway" 18080:8080 >/dev/null 2>&1 &
pf1=$!
kubectl port-forward "svc/$RELEASE-query-api" 18090:8090 >/dev/null 2>&1 &
pf2=$!
kubectl port-forward "svc/$RELEASE-web" 18088:8080 >/dev/null 2>&1 &
pf3=$!
trap 'kill $pf1 $pf2 $pf3 2>/dev/null || true' EXIT
sleep 3

ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
curl -fsS -X POST localhost:18080/v1/telemetry -H 'content-type: application/json' \
  -d "{\"source\":\"kind-demo\",\"external_id\":\"van-1\",\"asset_type\":\"vehicle\",\"ts\":\"$ts\",\"lat\":47.37,\"lon\":8.54}" >/dev/null ||
  fail "gateway refused the fix"
ok "fix accepted by the gateway"

for _ in $(seq 1 30); do
  if curl -fsS "localhost:18090/v1/assets/latest?bbox=8.5,47.3,8.6,47.4" | grep -q '"asset_key":"kind-demo:van-1"'; then
    ok "fix served by the query API"
    curl -fsS -o /dev/null localhost:18088/ || fail "the map did not answer"
    curl -fsS "localhost:18088/api/v1/assets/latest?bbox=8.5,47.3,8.6,47.4" | grep -q kind-demo || fail "the map's /api proxy did not reach the query API"
    ok "map served, its /api reaches the query API"
    curl -fsS localhost:18088/config.js | grep -q '"https://sso.example.test/realms/majid"' || fail "the map's /config.js does not carry the sign-in issuer set at install"
    ok "map reads its sign-in issuer at start (/config.js from the chart's web.oidc.issuer)"
    network_policy_check
    exit 0
  fi
  sleep 2
done
fail "the fix never reached the query API"
