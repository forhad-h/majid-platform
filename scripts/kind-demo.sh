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

grep -qx "$CLUSTER" <<<"$(kind get clusters)" || kind create cluster --name "$CLUSTER" --config deploy/kind/cluster.yaml
kubectl config use-context "kind-$CLUSTER" >/dev/null

if [[ "${SKIP_BUILD:-}" != "1" ]]; then
  docker build -t "majid-services:$TAG" .
  docker build -f deploy/docker/web.Dockerfile -t "majid-web:$TAG" .
fi
kind load docker-image --name "$CLUSTER" "majid-services:$TAG" "majid-web:$TAG"
ok "images loaded"

# The fleet broker's device listener needs the device CA and a broker certificate:
# the dev PKI (scripts/dev-pki.sh), as a Secret.
[[ -f .tmp/pki/device-ca.crt ]] || scripts/dev-pki.sh init >/dev/null
kubectl create secret generic majid-device-certs --dry-run=client -o yaml \
  --from-file=ca.crt=.tmp/pki/device-ca.crt --from-file=tls.crt=.tmp/pki/gateway.crt --from-file=tls.key=.tmp/pki/gateway.key |
  kubectl apply -f - >/dev/null

# The schema registry for other regions (crossRegionRegistry): on kind a NodePort,
# open only to one /24 of the docker network kind runs on, standing in for the
# other regions' ranges. Containers on that network but outside the cluster play
# another region's state mirror: one inside the range, one outside it.
kind_subnet=$(docker network inspect kind -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.0\.0/(8|1[0-6])$' | head -1) ||
  fail "the kind docker network has no IPv4 range of /16 or wider"
net_prefix=$(cut -d. -f1-2 <<<"$kind_subnet")
REGION_RANGE=$net_prefix.250.0/24
REGION_NODE_PORT=${REGION_NODE_PORT:-30081}

helm upgrade --install "$RELEASE" deploy/helm/majid \
  --set image.tag="$TAG" --set webImage.tag="$TAG" \
  --set crossRegionRegistry.enabled=true --set crossRegionRegistry.type=NodePort \
  --set crossRegionRegistry.nodePort="$REGION_NODE_PORT" --set-json "crossRegionRegistry.from=[\"$REGION_RANGE\"]" \
  --set web.oidc.issuer=https://sso.example.test/realms/majid \
  --set infra.emqx.enabled=true --set services.mqtt-bridge.enabled=true \
  --set infra.emqx.deviceListener.enabled=true --set infra.emqx.deviceListener.certSecret=majid-device-certs \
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

# A vehicle over MQTT: registered, it connects to the broker's device listener with
# its certificate and its fix reaches the query API; revoked while connected, the
# bridge disconnects it within seconds and the audit log says so.
devices() { kubectl exec "deploy/$RELEASE-mqtt-bridge" -- node --import tsx services/ingest-gateway/src/cli/devices.ts "$@"; }
mqtt_device_check() {
  local id=kind-van-mqtt
  [[ -f .tmp/pki/devices/$id.crt ]] || scripts/dev-pki.sh device "$id" >/dev/null
  devices add "$id" --source fleet-mqtt --actor kind-demo >/dev/null || fail "could not register $id"
  # Inside the release (its network policy lets release pods in); the broker's
  # certificate names localhost, so the client checks it under that name.
  kubectl run mqtt-van --image="majid-services:$TAG" --image-pull-policy=IfNotPresent --restart=Never \
    --labels="app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/name=mqtt-van" \
    --env="CA=$(base64 -w0 .tmp/pki/device-ca.crt)" --env="CERT=$(base64 -w0 ".tmp/pki/devices/$id.crt")" \
    --env="KEY=$(base64 -w0 ".tmp/pki/devices/$id.key")" --command -- node -e "
      const mqtt = require('mqtt');
      const b = (v) => Buffer.from(process.env[v], 'base64');
      const c = mqtt.connect('mqtts://$RELEASE-emqx:8883', { ca: b('CA'), cert: b('CERT'), key: b('KEY'), servername: 'localhost',
        clientId: '$id-1', protocolVersion: 5, reconnectPeriod: 2000, reconnectOnConnackError: true, connectTimeout: 15000 });
      // The broker may still be reaching the bridge's sign-in service just after the
      // install, so a refusal before the first connection is retried.
      let up = false;
      c.on('connect', () => { if (up) return; up = true; console.log('connected');
        setInterval(() => c.publish('fleet/$id/telemetry', JSON.stringify({ lat: 47.38, lon: 8.53, ts: new Date().toISOString() }), { qos: 1 }), 1000); });
      c.on('error', (e) => console.log('error ' + e.message));
      c.on('close', () => { if (up) { console.log('closed'); process.exit(0); } });
      setTimeout(() => process.exit(4), 120000);" >/dev/null
  for _ in $(seq 1 60); do grep -q '^connected' <<<"$(kubectl logs mqtt-van 2>/dev/null)" && break; sleep 2; done
  grep -q '^connected' <<<"$(kubectl logs mqtt-van 2>/dev/null)" || { kubectl logs mqtt-van >&2 || true; fail "a registered device could not connect to the device listener"; }
  ok "MQTT: a registered device connected to the broker's device listener with its certificate"
  for _ in $(seq 1 30); do
    grep -q "\"asset_key\":\"fleet-mqtt:$id\"" <<<"$(curl -fsS "localhost:18090/v1/assets/latest?bbox=8.5,47.3,8.6,47.4" || true)" && break
    sleep 2
  done
  grep -q "\"asset_key\":\"fleet-mqtt:$id\"" <<<"$(curl -fsS "localhost:18090/v1/assets/latest?bbox=8.5,47.3,8.6,47.4" || true)" || fail "the device's fix never reached the query API"
  ok "MQTT: its fix went through the bridge to the query API"
  local revoked_at=$SECONDS
  devices revoke "$id" --actor kind-demo >/dev/null || fail "could not revoke $id"
  for _ in $(seq 1 30); do grep -q '^closed' <<<"$(kubectl logs mqtt-van 2>/dev/null)" && break; sleep 1; done
  grep -q '^closed' <<<"$(kubectl logs mqtt-van 2>/dev/null)" || fail "the revoked device stayed connected"
  # The bridge writes the audit row just after closing the connection. (Read the
  # whole output first: grep -q would close the pipe on kubectl mid-write.)
  local audit=""
  for _ in $(seq 1 10); do
    audit=$(devices audit "$id" 2>&1 || true)
    grep -q device.disconnected <<<"$audit" && break
    sleep 1
  done
  grep -q device.disconnected <<<"$audit" || { echo "$audit" >&2; fail "the audit log has no device.disconnected for $id"; }
  grep -q "audit chain verifies" <<<"$audit" || { echo "$audit" >&2; fail "the audit chain does not verify"; }
  ok "MQTT: revoked while connected, the bridge disconnected it after $((SECONDS - revoked_at)) s (audit: device.disconnected)"
  kubectl delete pod mqtt-van --wait=false >/dev/null
}

# Another region's view of this registry: from outside the cluster, a caller in the
# allowed range reads the subjects (the telemetry schema the setup job registered);
# one outside the range gets nothing.
registry_from() { # ip -> the registry's subject list, as seen from a container at ip on the kind network
  docker run --rm --network kind --ip "$1" --entrypoint node "majid-services:$TAG" -e "
    fetch('http://$node_ip:$REGION_NODE_PORT/subjects', { signal: AbortSignal.timeout(5000) })
      .then(async (r) => { if (!r.ok) process.exit(3); console.log(await r.text()); })
      .catch(() => process.exit(2));" 2>/dev/null
}
cross_region_registry_check() {
  node_ip=$(docker inspect "$CLUSTER-control-plane" -f '{{with index .NetworkSettings.Networks "kind"}}{{.IPAddress}}{{end}}')
  [[ -n "$node_ip" ]] || fail "could not find the kind node's address"
  local subjects=""
  for _ in $(seq 1 10); do
    subjects=$(registry_from "$net_prefix.250.10" || true)
    grep -q telemetry <<<"$subjects" && break
    sleep 3
  done
  grep -q telemetry <<<"$subjects" || fail "from $net_prefix.250.10 (in $REGION_RANGE), the registry at $node_ip:$REGION_NODE_PORT did not answer with the telemetry subject (got: ${subjects:-nothing})"
  ok "cross-region registry: from outside the cluster, a caller in $REGION_RANGE reads the subjects ($subjects)"
  if registry_from "$net_prefix.251.10" >/dev/null; then
    fail "a caller outside $REGION_RANGE ($net_prefix.251.10) reached the registry (network policy not applied to it?)"
  fi
  ok "cross-region registry: a caller outside $REGION_RANGE gets no answer"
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
  if grep -q '"asset_key":"kind-demo:van-1"' <<<"$(curl -fsS "localhost:18090/v1/assets/latest?bbox=8.5,47.3,8.6,47.4" || true)"; then
    ok "fix served by the query API"
    curl -fsS -o /dev/null localhost:18088/ || fail "the map did not answer"
    grep -q kind-demo <<<"$(curl -fsS "localhost:18088/api/v1/assets/latest?bbox=8.5,47.3,8.6,47.4" || true)" || fail "the map's /api proxy did not reach the query API"
    ok "map served, its /api reaches the query API"
    grep -q '"https://sso.example.test/realms/majid"' <<<"$(curl -fsS localhost:18088/config.js || true)" || fail "the map's /config.js does not carry the sign-in issuer set at install"
    ok "map reads its sign-in issuer at start (/config.js from the chart's web.oidc.issuer)"
    mqtt_device_check
    network_policy_check
    cross_region_registry_check
    exit 0
  fi
  sleep 2
done
fail "the fix never reached the query API"
