#!/usr/bin/env bash
# The MQTT broker as production runs it (deploy/helm/emqx, which deploy/terraform/aws
# installs in the data namespace), on a kind cluster of its own: three EMQX nodes
# clustered over DNS, the platform in the majid namespace reaching it as the prod
# overlay does (external.mqttUrl, the bridge's MQTT_ADMIN_URL), and vehicles coming
# in from outside the cluster through a NodePort standing in for the NLB. Checks:
#   - the three nodes form one cluster;
#   - the dashboard refuses its default password;
#   - a registered device connects with its certificate and its fix reaches the
#     query API through the bridge;
#   - a device certificate whose device isn't registered, and a client without a
#     certificate, are refused;
#   - the node holding the device's connection is lost: the device reconnects to
#     another node through the load balancer, its next fix gets through, and the
#     node rejoins the cluster;
#   - revoked while connected, the bridge disconnects it through the broker's REST
#     API and the audit log says so;
#   - network policies: only the platform's namespace reaches MQTT (1883).
#
#   scripts/emqx-kind.sh          (SKIP_BUILD=1 to reuse images already built)
#
# Needs docker, kind, helm, kubectl, jq and openssl.
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=${KIND_CLUSTER:-mqtt}
TAG=${IMAGE_TAG:-dev}
NS=majid
DATA=data
PKI=.tmp/pki
WORK=.tmp/emqx-kind
mkdir -p "$WORK"
DEVICE=kind-van-emqx
STRANGER=kind-van-emqx-unregistered
ADMIN_SECRET=kind-admin-$RANDOM$RANDOM

fail() {
  echo "emqx kind: FAIL: $*" >&2
  kubectl -n "$DATA" get pods -o wide >&2 || true
  kubectl -n "$DATA" logs -l app.kubernetes.io/name=emqx --tail=30 --prefix >&2 || true
  kubectl -n "$NS" get pods -o wide >&2 || true
  kubectl -n "$NS" logs -l app.kubernetes.io/name=mqtt-bridge --tail=30 --prefix >&2 || true
  [[ -f "$WORK/van.log" ]] && { echo "--- device log" >&2; tail -20 "$WORK/van.log" >&2; }
  exit 1
}
ok() { echo "emqx kind: ok: $*"; }
trap 'fail "line $LINENO failed: $BASH_COMMAND"' ERR
cleanup() {
  docker rm -f emqx-kind-van >/dev/null 2>&1 || true
  [[ -n "${pf:-}" ]] && kill "$pf" 2>/dev/null || true
}
trap cleanup EXIT

grep -qx "$CLUSTER" <<<"$(kind get clusters)" || kind create cluster --name "$CLUSTER" --config deploy/kind/cluster.yaml
kubectl config use-context "kind-$CLUSTER" >/dev/null
if [[ "${SKIP_BUILD:-}" != "1" ]]; then
  docker build -t "majid-services:$TAG" .
  docker build -f deploy/docker/web.Dockerfile -t "majid-web:$TAG" .
fi
kind load docker-image --name "$CLUSTER" "majid-services:$TAG" "majid-web:$TAG"

# What deploy/terraform/aws makes: the broker's Secret (REST API key, cluster
# secret, dashboard password) and the device listener's certificates (the dev PKI:
# the device CA, and a broker certificate for localhost).
[[ -f "$PKI/device-ca.crt" ]] || scripts/dev-pki.sh init >/dev/null
kubectl create namespace "$DATA" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n "$DATA" create secret generic emqx-secrets --dry-run=client -o yaml \
  --from-literal=EMQX_API_KEYS="majid-bridge:$ADMIN_SECRET:administrator" \
  --from-literal=EMQX_NODE_COOKIE="cookie-$RANDOM$RANDOM$RANDOM" \
  --from-literal=EMQX_DASHBOARD_PASSWORD="dash-$RANDOM$RANDOM$RANDOM" | kubectl apply -f - >/dev/null
kubectl -n "$DATA" create secret generic emqx-device-tls --dry-run=client -o yaml \
  --from-file=ca.crt="$PKI/device-ca.crt" --from-file=tls.crt="$PKI/gateway.crt" --from-file=tls.key="$PKI/gateway.key" |
  kubectl apply -f - >/dev/null

# The broker first (the chart as Terraform installs it, with small requests and a
# NodePort in place of the NLB), then the platform, whose bridge connects to it.
helm upgrade --install emqx deploy/helm/emqx -n "$DATA" \
  --set resources.requests.cpu=50m --set resources.requests.memory=256Mi \
  --set deviceListener.enabled=true --set deviceListener.certSecret=emqx-device-tls \
  --set deviceListener.service.type=NodePort \
  --wait --timeout 10m >/dev/null || fail "the broker's three nodes did not become ready"
status=$(kubectl -n "$DATA" exec emqx-0 -c emqx -- emqx ctl cluster status)
running=$(grep -o "emqx@emqx-[0-9]" <<<"${status%%stopped_nodes*}" | sort -u | wc -l)
[[ "$running" == 3 ]] || { echo "$status" >&2; fail "the cluster has $running running nodes, not 3"; }
ok "three EMQX nodes found each other over DNS and run as one cluster"

data_ns='{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"data"}}}'
helm upgrade --install majid deploy/helm/majid -n "$NS" --create-namespace \
  --set image.tag="$TAG" --set webImage.tag="$TAG" \
  --set web.oidc.issuer=https://sso.example.test/realms/majid \
  --set services.mqtt-bridge.enabled=true \
  --set external.mqttUrl="mqtt://emqx.$DATA.svc:1883" \
  --set services.mqtt-bridge.env.MQTT_ADMIN_URL="http://emqx.$DATA.svc:18083" \
  --set services.mqtt-bridge.env.MQTT_ADMIN_KEY=majid-bridge \
  --set services.mqtt-bridge.env.MQTT_ADMIN_SECRET="$ADMIN_SECRET" \
  --set-json "networkPolicy.mqttAuthFrom=[$data_ns]" \
  --set-json "networkPolicy.egress.to=[{\"to\":[$data_ns]}]" \
  --wait --wait-for-jobs --timeout 15m >/dev/null || fail "the platform did not become ready"
ok "the platform is up in $NS, on the broker in $DATA"

# From inside the platform's namespace: the broker's REST API, as the bridge calls it.
api() { # path -> body
  kubectl -n "$NS" exec deploy/majid-mqtt-bridge -- node -e "
    fetch('http://emqx.$DATA.svc:18083$1', { headers: { authorization: 'Basic ' + Buffer.from('majid-bridge:$ADMIN_SECRET').toString('base64') } })
      .then(async (r) => console.log(r.status, await r.text())).catch((e) => console.log('error', e.message));"
}
login=$(kubectl -n "$NS" exec deploy/majid-mqtt-bridge -- node -e "
  fetch('http://emqx.$DATA.svc:18083/api/v5/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'public' }) }).then((r) => console.log(r.status)).catch((e) => console.log('error', e.message));")
[[ "$login" == 401 ]] || fail "the dashboard's default password got $login, not 401"
ok "the dashboard refuses its default password"

node_ip=$(docker inspect "$CLUSTER-control-plane" -f '{{with index .NetworkSettings.Networks "kind"}}{{.IPAddress}}{{end}}')
port=$(kubectl -n "$DATA" get svc emqx-devices -o jsonpath='{.spec.ports[?(@.name=="mqtts")].nodePort}')
[[ -n "$node_ip" && -n "$port" ]] || fail "could not find the node's address and the device listener's node port"

devices() { kubectl -n "$NS" exec deploy/majid-mqtt-bridge -- node --import tsx services/ingest-gateway/src/cli/devices.ts "$@"; }
for d in "$DEVICE" "$STRANGER"; do [[ -f "$PKI/devices/$d.crt" ]] || scripts/dev-pki.sh device "$d" >/dev/null; done
devices add "$DEVICE" --source fleet-mqtt --actor emqx-kind >/dev/null || fail "could not register $DEVICE"

# A client on the kind network, outside the cluster. The van keeps publishing a fix
# a second, reconnects on its own, and logs "connected N", "closed" and errors; the
# longitude says which connection sent the fix (8.50 + N/100).
client() { # name device-or-empty once|keep
  docker run -d --name "$1" --network kind --user "$(id -u):$(id -g)" -v "$PWD/$PKI:/pki:ro" \
    --entrypoint node "majid-services:$TAG" -e "
    const fs = require('fs'), mqtt = require('mqtt');
    const who = '$2';
    const c = mqtt.connect('mqtts://$node_ip:$port', { ca: fs.readFileSync('/pki/device-ca.crt'), servername: 'localhost',
      ...(who ? { cert: fs.readFileSync('/pki/devices/' + who + '.crt'), key: fs.readFileSync('/pki/devices/' + who + '.key') } : {}),
      clientId: (who || 'nobody') + '-1', protocolVersion: 5, connectTimeout: 10000,
      reconnectPeriod: '$3' === 'keep' ? 1000 : 0, reconnectOnConnackError: '$3' === 'keep' });
    let n = 0, timer;
    c.on('connect', () => { n++; console.log('connected ' + n); clearInterval(timer);
      timer = setInterval(() => c.publish('fleet/' + who + '/telemetry',
        JSON.stringify({ lat: 47.38, lon: (850 + n) / 100, ts: new Date().toISOString() }), { qos: 1 }), 1000); });
    c.on('error', (e) => console.log('error ' + e.message));
    c.on('close', () => { console.log('closed'); clearInterval(timer); if ('$3' !== 'keep') process.exit(0); });
    setTimeout(() => process.exit(0), 300000);" >/dev/null
}
log_of() { docker logs "$1" 2>&1 || true; }

kubectl -n "$NS" port-forward svc/majid-query-api 18090:8090 >/dev/null 2>&1 &
pf=$!
latest() { curl -fsS "http://127.0.0.1:18090/v1/assets/latest?bbox=8.4,47.3,8.6,47.4" 2>/dev/null || true; }
fix_with_lon() { # lon -> waits until the device's latest fix has that longitude
  for _ in $(seq 1 45); do
    [[ "$(latest | jq -r --arg k "fleet-mqtt:$DEVICE" '.assets[]? | select(.asset_key == $k) | .lon' 2>/dev/null)" == "$1" ]] && return 0
    sleep 2
  done
  return 1
}

client emqx-kind-van "$DEVICE" keep
for _ in $(seq 1 60); do grep -q '^connected 1' <<<"$(log_of emqx-kind-van)" && break; sleep 2; done
grep -q '^connected 1' <<<"$(log_of emqx-kind-van)" || fail "a registered device could not connect through the device listener"
ok "a registered device connected from outside the cluster with its certificate"
fix_with_lon 8.51 || { latest >&2; fail "the device's fix never reached the query API"; }
ok "its fix went through the bridge to the query API"

docker rm -f emqx-kind-stranger emqx-kind-nocert >/dev/null 2>&1 || true
client emqx-kind-stranger "$STRANGER" once
client emqx-kind-nocert "" once
sleep 12
! grep -q '^connected' <<<"$(log_of emqx-kind-stranger)" || fail "a device that isn't registered connected"
! grep -q '^connected' <<<"$(log_of emqx-kind-nocert)" || fail "a client without a certificate connected"
docker rm -f emqx-kind-stranger emqx-kind-nocert >/dev/null
ok "a certificate whose device isn't registered, and a client without one, are refused"

# Lose the node holding the van's connection.
holder=""
for _ in $(seq 1 10); do
  holder=$(api "/api/v5/clients/$DEVICE-1" | grep -o 'emqx@emqx-[0-9]' | head -1 | cut -d@ -f2 || true)
  [[ -n "$holder" ]] && break
  sleep 1
done
[[ -n "$holder" ]] || fail "the REST API doesn't say which node holds the device"
kubectl -n "$DATA" delete pod "$holder" --grace-period=1 --wait=false >/dev/null
for _ in $(seq 1 60); do grep -q '^connected 2' <<<"$(log_of emqx-kind-van)" && break; sleep 2; done
grep -q '^connected 2' <<<"$(log_of emqx-kind-van)" || fail "the device did not reconnect after $holder was lost"
fix_with_lon 8.52 || { latest >&2; fail "no fix got through after the device reconnected"; }
ok "$holder lost: the device reconnected to another node and its next fix got through"
kubectl -n "$DATA" rollout status statefulset/emqx --timeout=5m >/dev/null || fail "$holder did not come back"
for _ in $(seq 1 30); do
  status=$(kubectl -n "$DATA" exec emqx-0 -c emqx -- emqx ctl cluster status 2>/dev/null || true)
  [[ "$(grep -o "emqx@emqx-[0-9]" <<<"${status%%stopped_nodes*}" | sort -u | wc -l)" == 3 ]] && break
  sleep 2
done
[[ "$(grep -o "emqx@emqx-[0-9]" <<<"${status%%stopped_nodes*}" | sort -u | wc -l)" == 3 ]] || { echo "$status" >&2; fail "$holder did not rejoin the cluster"; }
ok "$holder rejoined: three running nodes again"

# Revoked while connected: the bridge kicks it through the REST API, and its
# reconnects are refused.
devices revoke "$DEVICE" --actor emqx-kind >/dev/null || fail "could not revoke $DEVICE"
revoked_at=$SECONDS
closes=$(grep -c '^closed' <<<"$(log_of emqx-kind-van)" || true)
for _ in $(seq 1 30); do [[ "$(grep -c '^closed' <<<"$(log_of emqx-kind-van)" || true)" -gt "$closes" ]] && break; sleep 1; done
[[ "$(grep -c '^closed' <<<"$(log_of emqx-kind-van)" || true)" -gt "$closes" ]] || fail "the revoked device stayed connected"
took=$((SECONDS - revoked_at))
sleep 8
! grep -q '^connected 3' <<<"$(log_of emqx-kind-van)" || fail "the revoked device connected again"
audit=""
for _ in $(seq 1 15); do
  audit=$(devices audit "$DEVICE" 2>&1 || true)
  grep -q device.disconnected <<<"$audit" && break
  sleep 2
done
grep -q device.disconnected <<<"$audit" || { echo "$audit" >&2; fail "the audit log has no device.disconnected for $DEVICE"; }
ok "revoked while connected: disconnected after $took s through the broker's REST API, refused since (audit: device.disconnected)"
docker rm -f emqx-kind-van >/dev/null

# Only the platform's namespace reaches MQTT: a pod in another namespace times out.
tcp_probe() { # namespace name labels -> exit code of a TCP connect to emqx:1883
  kubectl -n "$1" run "$2" --image="majid-services:$TAG" --image-pull-policy=IfNotPresent --restart=Never --rm -i --quiet \
    ${3:+--labels="$3"} --command -- node -e "
      setTimeout(() => {
        const s = require('net').connect(1883, 'emqx.$DATA.svc');
        s.setTimeout(4000, () => process.exit(2));
        s.on('connect', () => process.exit(0));
        s.on('error', () => process.exit(1));
      }, 5000);" >/dev/null 2>&1
}
tcp_probe "$NS" np-insider "app.kubernetes.io/instance=majid,app.kubernetes.io/name=np-probe" || fail "a pod of the platform could not reach MQTT"
if tcp_probe default np-outsider ""; then fail "a pod in another namespace reached MQTT (network policies not enforced?)"; fi
ok "network policies: only the platform's namespace reaches MQTT"
