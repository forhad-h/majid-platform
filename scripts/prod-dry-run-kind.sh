#!/usr/bin/env bash
# A production dry run on kind: the platform installed with the prod overlay's own
# values (deploy/kustomize/overlays/prod/values.yaml) beside what
# deploy/terraform/aws installs in the cluster, each with Terraform's settings, and
# stand-ins only for what AWS runs outside it (deploy/kind/aws-stand-ins.yaml; the
# few values that differ are in deploy/kind/prod-dry-run-values.yaml, each with its
# reason):
#   - images scanned, pushed to a registry, signed and their SBOMs attested by this
#     workflow (scripts/image-scan.sh, scripts/image-sign.sh);
#   - Kyverno with the image policy enforcing (deploy/helm/image-policy);
#   - Vault, three servers, with deploy/terraform/vault-config applied;
#   - the schema registry (three Redpanda nodes) and the MQTT broker (three EMQX
#     nodes) in the data namespace;
#   - the platform in the majid namespace at the prod replica counts, on Vault,
#     with the gateway on mTLS and NodePorts standing in for the NLBs.
# Checks:
#   - every pod of the platform runs a signed image pinned to its digest, and a pod
#     with an unsigned copy is refused in the platform's namespace;
#   - the platform has no Kubernetes Secret: its pods get their secrets and their
#     own database users from Vault;
#   - the setup job registered the telemetry schema in the data namespace's
#     registry, which a pod of another namespace can't reach;
#   - a registered, pinned device's fix over HTTPS with its certificate, from
#     outside the cluster, reaches the query API; an unregistered one gets 403;
#   - a registered device over MQTT, from outside the cluster through the broker's
#     device listener, gets its fix to the query API;
#   - the gateway's plain health port answers /readyz from outside.
#
#   kind create cluster --name prod --config deploy/kind/cluster-registry.yaml && scripts/prod-dry-run-kind.sh
#
# Needs docker, kind, helm, kubectl, terraform, cosign, jq and openssl, and in
# GitHub Actions `id-token: write` (keyless signing) and GITHUB_REPOSITORY.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD

CLUSTER=${KIND_CLUSTER:-prod}
export TAG=${TAG:-dryrun}
NS=majid
DATA=data
WORK=$ROOT/.tmp/prod-dry-run
PKI=.tmp/pki
mkdir -p "$WORK"
HTTPS_DEVICE=dry-run-van-https
MQTT_DEVICE=dry-run-van-mqtt
STRANGER=dry-run-van-unregistered
KYVERNO_CHART_VERSION=$(awk '/variable "kyverno_chart_version"/ { on = 1 } on && /default/ { gsub(/"/, "", $3); print $3; exit }' deploy/terraform/aws/variables.tf)

fail() {
  echo "prod dry run: FAIL: $*" >&2
  kubectl -n "$NS" get pods -o wide >&2 || true
  kubectl -n "$NS" get events --sort-by=.lastTimestamp 2>/dev/null | tail -20 >&2 || true
  kubectl -n "$DATA" get pods -o wide >&2 || true
  kubectl -n kyverno logs -l app.kubernetes.io/component=admission-controller --tail=20 >&2 || true
  exit 1
}
ok() { echo "prod dry run: ok: $*"; }
trap 'fail "line $LINENO failed: $BASH_COMMAND"' ERR
cleanup() { kill "${pf:-}" "${pfq:-}" 2>/dev/null || true; docker rm -f dry-run-mqtt-van >/dev/null 2>&1 || true; }
trap cleanup EXIT
kubectl config use-context "kind-$CLUSTER" >/dev/null

# A registry on the kind network, standing in for GHCR: the host pushes on
# localhost:5001, the node pulls from it and Kyverno reads signatures from it.
docker inspect kind-registry >/dev/null 2>&1 ||
  docker run -d --restart=always --name kind-registry --network kind -p 127.0.0.1:5001:5000 registry:2 >/dev/null
reg_ip=$(docker inspect kind-registry -f '{{with index .NetworkSettings.Networks "kind"}}{{.IPAddress}}{{end}}')
[[ -n "$reg_ip" ]] || fail "the registry has no address on the kind network"
REG="$reg_ip:5000"
docker exec "$CLUSTER-control-plane" sh -c "mkdir -p /etc/containerd/certs.d/$REG && printf '[host.\"http://$REG\"]\n  capabilities = [\"pull\", \"resolve\"]\n' > /etc/containerd/certs.d/$REG/hosts.toml"

# 1. The images as .github/workflows/images.yml publishes them: scanned, SBOMs,
# pushed, signed and attested by this workflow, verified.
if [[ "${SKIP_BUILD:-}" != "1" ]]; then
  docker build -q -t "majid-services:$TAG" . >/dev/null
  docker build -q -f deploy/docker/web.Dockerfile -t "majid-web:$TAG" . >/dev/null
fi
scripts/image-scan.sh "majid-services:$TAG" "majid-web:$TAG" >"$WORK/scan.log" 2>&1 || { tail -20 "$WORK/scan.log" >&2; fail "the image scan"; }
REGISTRY=localhost:5001 scripts/image-sign.sh "majid-services:$TAG" "majid-web:$TAG" >"$WORK/sign.log" 2>&1 ||
  { tail -20 "$WORK/sign.log" >&2; fail "pushing and signing the images"; }
ok "images scanned, pushed to the registry, signed and their SBOMs attested"

# 2. Kyverno and the policy, as admission.tf installs them (one admission
# controller on one node, not three), covering the registry's image names.
helm upgrade --install kyverno oci://ghcr.io/kyverno/charts/kyverno --version "$KYVERNO_CHART_VERSION" -n kyverno --create-namespace \
  --set admissionController.replicas=1 \
  --set admissionController.container.extraArgs.allowInsecureRegistry=true \
  --set backgroundController.enabled=false --set cleanupController.enabled=false --set reportsController.enabled=false \
  --wait --timeout 10m >/dev/null || fail "Kyverno did not become ready"
helm upgrade --install image-policy deploy/helm/image-policy -n kyverno \
  --set-json "images=[\"$REG/majid-services*\",\"$REG/majid-web*\"]" --set failureAction=Enforce \
  --set "signer.subjectRegExp=^https://github\\.com/${GITHUB_REPOSITORY//./\\.}/\\.github/workflows/.+\$" \
  >/dev/null || fail "installing the image policy"
kubectl wait clusterpolicy/majid-signed-images --for=condition=Ready --timeout=120s >/dev/null || fail "the policy did not become ready"
ok "Kyverno $KYVERNO_CHART_VERSION with the image policy enforcing"

# 3. The stand-ins for AWS, then what Terraform installs in the cluster.
kubectl apply -f deploy/kind/aws-stand-ins.yaml >/dev/null
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl create namespace "$DATA" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
for s in statefulset/kafka deploy/redis statefulset/timescale statefulset/clickhouse; do
  kubectl -n aws rollout status "$s" --timeout=10m >/dev/null || fail "the stand-in $s did not become ready"
done
ok "stand-ins for MSK, ElastiCache, and TimescaleDB and ClickHouse on EC2 are up"

# The schema registry with schema-registry.tf's values (smaller requests).
helm upgrade --install schema-registry deploy/helm/schema-registry -n "$DATA" \
  --set replicas=3 --set-json 'networkPolicy={"enabled":true,"clientNamespaces":["majid"]}' \
  --set resources.requests.cpu=20m --set resources.requests.memory=512Mi \
  --wait --timeout 10m >/dev/null || fail "the schema registry's three nodes did not become ready"
ok "the schema registry: three Redpanda nodes in $DATA"

# The MQTT broker with emqx.tf's values: the Secret Terraform makes, the device
# certificates (the dev PKI: device CA, a broker certificate for localhost), and a
# NodePort in place of the NLB.
[[ -f "$PKI/device-ca.crt" ]] || scripts/dev-pki.sh init >/dev/null
ADMIN_SECRET=dryrun-$RANDOM$RANDOM$RANDOM
kubectl -n "$DATA" create secret generic emqx-secrets --dry-run=client -o yaml \
  --from-literal=EMQX_API_KEYS="majid-bridge:$ADMIN_SECRET:administrator" \
  --from-literal=EMQX_NODE_COOKIE="cookie-$RANDOM$RANDOM$RANDOM" \
  --from-literal=EMQX_DASHBOARD_PASSWORD="dash-$RANDOM$RANDOM$RANDOM" | kubectl apply -f - >/dev/null
kubectl -n "$DATA" create secret generic emqx-device-tls --dry-run=client -o yaml \
  --from-file=ca.crt="$PKI/device-ca.crt" --from-file=tls.crt="$PKI/gateway.crt" --from-file=tls.key="$PKI/gateway.key" |
  kubectl apply -f - >/dev/null
helm upgrade --install emqx deploy/helm/emqx -n "$DATA" \
  --set replicas=3 --set secretName=emqx-secrets --set auth.url="http://majid-mqtt-bridge.$NS.svc:8096/mqtt" \
  --set deviceListener.enabled=true --set deviceListener.certSecret=emqx-device-tls --set deviceListener.service.type=NodePort \
  --set-json 'networkPolicy={"enabled":true,"clientNamespaces":["majid"]}' \
  --set resources.requests.cpu=20m --set resources.requests.memory=256Mi \
  --wait --timeout 10m >/dev/null || fail "the MQTT broker's three nodes did not become ready"
ok "the MQTT broker: three EMQX nodes in $DATA"

# Vault (three servers, Terraform's values) and vault-config; Vault signs in to the
# stand-in TimescaleDB as vault, made as cloud-init makes it.
# shellcheck source=scripts/lib/vault-kind.sh
. scripts/lib/vault-kind.sh
WORK=$WORK/vault
mkdir -p "$WORK"
vault_kind_up
vault_kind_forward
kubectl -n aws exec timescale-0 -- psql -U majid -d majid -v ON_ERROR_STOP=1 -tAc \
  "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vault') THEN CREATE ROLE vault LOGIN SUPERUSER PASSWORD 'dry-run'; END IF; END \$\$" >/dev/null ||
  fail "could not create the vault database role"
vault_kind_apply prod "timescale.aws.svc:5432/majid?sslmode=disable" dry-run 3600 86400
WORK=$ROOT/.tmp/prod-dry-run
kubectl -n vault rollout status deploy/vault-agent-injector --timeout=300s >/dev/null || fail "the agent injector did not become ready"
# The operator's secrets, as the deployment guide's step 3 writes them.
vault vault-0 kv put secret/majid/prod CLICKHOUSE_PASSWORD=majid \
  MQTT_SERVICE_USERS=majid-bridge:dry-run-bridge:superuser MQTT_BRIDGE_PASSWORD=dry-run-bridge \
  MQTT_ADMIN_KEY=majid-bridge MQTT_ADMIN_SECRET="$ADMIN_SECRET" >/dev/null || fail "kv put"
ok "Vault: three servers, vault-config applied, the platform's secrets written"

# 4. The gateway's Secret (deployment guide, step 4), then the platform with the
# prod overlay's values.
kubectl -n "$NS" create secret generic majid-gateway-tls --dry-run=client -o yaml \
  --from-file=tls.crt="$PKI/gateway.crt" --from-file=tls.key="$PKI/gateway.key" --from-file=ca.crt="$PKI/device-ca.crt" |
  kubectl apply -f - >/dev/null
helm upgrade --install majid deploy/helm/majid -n "$NS" \
  -f deploy/kustomize/overlays/prod/values.yaml -f deploy/kind/prod-dry-run-values.yaml \
  --set image.repository="$REG/majid-services" --set image.tag="$TAG" \
  --set webImage.repository="$REG/majid-web" --set webImage.tag="$TAG" \
  --wait --wait-for-jobs --timeout 20m >"$WORK/install.log" 2>&1 || { tail -20 "$WORK/install.log" >&2; fail "the platform did not become ready"; }
kubectl apply -n "$NS" -k deploy/kustomize/base >/dev/null
ready=$(kubectl -n "$NS" get deploy -o json | jq -r '.items[] | "\(.metadata.name) \(.status.readyReplicas // 0)/\(.spec.replicas)"')
while read -r name count; do
  [[ "${count%/*}" == "${count#*/}" ]] || fail "$name has $count replicas ready"
done <<<"$ready"
ok "the platform is up with the prod overlay's values: $(tr '\n' ' ' <<<"$ready")"

# Signed images only: every container of the platform's pods runs an image from
# the registry pinned to a digest, and an unsigned copy is refused.
unpinned=$(kubectl -n "$NS" get pods -o json | jq -r --arg reg "$REG/" \
  '.items[] | .metadata.name as $p | (.spec.containers + (.spec.initContainers // []))[] | select(.image | startswith($reg)) | select(.image | contains("@sha256:") | not) | "\($p) \(.image)"')
[[ -z "$unpinned" ]] || fail "containers not pinned to a verified digest: $unpinned"
pinned=$(kubectl -n "$NS" get pods -o json | jq '[.items[].spec.containers[] | select(.image | contains("@sha256:"))] | length')
[[ "$pinned" -gt 0 ]] || fail "no container runs a pinned image"
if kubectl -n "$NS" run unsigned --image="$REG/majid-services:$TAG-unsigned" --restart=Never --command -- sleep 60 >"$WORK/unsigned.txt" 2>&1; then
  fail "a pod with an unsigned image was admitted in $NS"
fi
grep -q majid-signed-images "$WORK/unsigned.txt" || { cat "$WORK/unsigned.txt" >&2; fail "the unsigned pod was refused, but not by the policy"; }
ok "signed images only: $pinned containers run images pinned to their verified digests; an unsigned copy is refused"

# Secrets from Vault only.
secrets=$(kubectl -n "$NS" get secret -l app.kubernetes.io/instance=majid -o name | grep -c -- '-secrets$' || true)
[[ $secrets == 0 ]] || fail "the platform has a Kubernetes Secret of its own"
gw=$(kubectl -n "$NS" get pod -l app.kubernetes.io/name=ingest-gateway -o jsonpath='{.items[0].metadata.name}')
kubectl -n "$NS" exec "$gw" -c ingest-gateway -- sh -c 'grep -q "^export DATABASE_URL=\"postgres://v-kubernet" /vault/secrets/env' ||
  fail "the gateway has no database user from Vault"
ok "secrets: no Kubernetes Secret; the pods' secrets and database users come from Vault"

# The schema registry in the data namespace holds the schema the setup job registered.
# (Plain http with the registry's media type, as the services' client asks it.)
subjects=""
for _ in 1 2 3 4 5; do
  subjects=$(kubectl -n "$NS" exec "$gw" -c ingest-gateway -- node -e "
    require('http').get('http://schema-registry.$DATA.svc:8081/subjects', { headers: { accept: 'application/vnd.schemaregistry.v1+json' }, timeout: 5000 },
      (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => console.log(r.statusCode, b)); })
      .on('error', (e) => console.log('error', e.code || '', e.message));" 2>&1 || true)
  grep -q telemetry.raw-value <<<"$subjects" && break
  sleep 3
done
grep -q telemetry.raw-value <<<"$subjects" || fail "the registry in $DATA has no telemetry.raw-value ($subjects)"
np_probe() { # namespace name host port -> exit code of a TCP connect from a new pod
  kubectl -n "$1" run "$2" --image=busybox:1.36 --restart=Never --rm -i --quiet --command -- \
    sh -c "sleep 5; nc -w 4 -z $3 $4" >/dev/null 2>&1
}
if np_probe default np-outsider "schema-registry.$DATA.svc" 8081; then fail "a pod of another namespace reached the schema registry"; fi
ok "the setup job registered the telemetry schema in $DATA's registry, which other namespaces can't reach"

# Devices from outside the cluster, through the NodePorts standing in for the NLBs.
node_ip=$(docker inspect "$CLUSTER-control-plane" -f '{{with index .NetworkSettings.Networks "kind"}}{{.IPAddress}}{{end}}')
gw_port=$(kubectl -n "$NS" get svc majid-ingest-gateway -o jsonpath='{.spec.ports[?(@.name=="http")].nodePort}')
health_port=$(kubectl -n "$NS" get svc majid-ingest-gateway -o jsonpath='{.spec.ports[?(@.name=="health")].nodePort}')
mqtt_port=$(kubectl -n "$DATA" get svc emqx-devices -o jsonpath='{.spec.ports[?(@.name=="mqtts")].nodePort}')
[[ -n "$node_ip" && -n "$gw_port" && -n "$health_port" && -n "$mqtt_port" ]] || fail "could not find the node ports"
for d in "$HTTPS_DEVICE" "$MQTT_DEVICE" "$STRANGER"; do [[ -f "$PKI/devices/$d.crt" ]] || scripts/dev-pki.sh device "$d" >/dev/null; done
devices() { kubectl -n "$NS" exec "$gw" -c ingest-gateway -- sh -c ". /vault/secrets/env; exec node --import tsx services/ingest-gateway/src/cli/devices.ts $*"; }
pin=$(openssl x509 -in "$PKI/devices/$HTTPS_DEVICE.crt" -noout -fingerprint -sha256 | cut -d= -f2)
devices add "$HTTPS_DEVICE" --source fleet-http --pin "$pin" --actor prod-dry-run >/dev/null || fail "could not register $HTTPS_DEVICE"
devices add "$MQTT_DEVICE" --source fleet-mqtt --actor prod-dry-run >/dev/null || fail "could not register $MQTT_DEVICE"

post() { # device -> status code, or "handshake"
  docker run --rm --network kind --user "$(id -u):$(id -g)" -v "$PWD/$PKI:/pki:ro" --entrypoint node "majid-services:$TAG" -e "
    const fs = require('fs'), https = require('https');
    const req = https.request({ host: '$node_ip', port: $gw_port, path: '/v1/telemetry', method: 'POST', servername: 'localhost',
      ca: fs.readFileSync('/pki/device-ca.crt'), headers: { 'content-type': 'application/json' },
      cert: fs.readFileSync('/pki/devices/$1.crt'), key: fs.readFileSync('/pki/devices/$1.key'), timeout: 10000 },
      (res) => { res.resume(); console.log(res.statusCode); });
    req.on('error', () => console.log('handshake'));
    req.on('timeout', () => { console.log('timeout'); req.destroy(); });
    req.end(JSON.stringify({ ts: new Date().toISOString(), lat: 47.39, lon: 8.52 }));" 2>/dev/null || echo client-failed
}
code=""
for _ in $(seq 1 10); do code=$(post "$HTTPS_DEVICE"); [[ "$code" == 202 ]] && break; sleep 3; done
[[ "$code" == 202 ]] || fail "the registered device's fix over HTTPS got $code, not 202"
[[ "$(post "$STRANGER")" == 403 ]] || fail "an unregistered device's certificate was not refused with 403"
ok "gateway on mTLS from outside: the registered, pinned device's fix accepted; an unregistered device refused (403)"

docker run -d --name dry-run-mqtt-van --network kind --user "$(id -u):$(id -g)" -v "$PWD/$PKI:/pki:ro" \
  --entrypoint node "majid-services:$TAG" -e "
  const fs = require('fs'), mqtt = require('mqtt');
  const c = mqtt.connect('mqtts://$node_ip:$mqtt_port', { ca: fs.readFileSync('/pki/device-ca.crt'), servername: 'localhost',
    cert: fs.readFileSync('/pki/devices/$MQTT_DEVICE.crt'), key: fs.readFileSync('/pki/devices/$MQTT_DEVICE.key'),
    clientId: '$MQTT_DEVICE-1', protocolVersion: 5, reconnectPeriod: 2000, reconnectOnConnackError: true, connectTimeout: 10000 });
  let timer;
  c.on('connect', () => { console.log('connected'); clearInterval(timer);
    timer = setInterval(() => c.publish('fleet/$MQTT_DEVICE/telemetry', JSON.stringify({ lat: 47.38, lon: 8.53, ts: new Date().toISOString() }), { qos: 1 }), 1000); });
  c.on('error', (e) => console.log('error ' + e.message));
  setTimeout(() => process.exit(0), 300000);" >/dev/null
for _ in $(seq 1 60); do grep -q '^connected' <<<"$(docker logs dry-run-mqtt-van 2>&1)" && break; sleep 2; done
grep -q '^connected' <<<"$(docker logs dry-run-mqtt-van 2>&1)" || { docker logs dry-run-mqtt-van 2>&1 | tail -5 >&2; fail "the MQTT device could not connect through the broker's device listener"; }

kubectl -n "$NS" port-forward svc/majid-query-api 18090:8090 >/dev/null 2>&1 &
pfq=$!
sleep 3
latest() { curl -fsS "http://127.0.0.1:18090/v1/assets/latest?bbox=8.4,47.3,8.6,47.4" 2>/dev/null || true; }
found=""
for _ in $(seq 1 45); do
  found=$(latest | jq -r '[.assets[]?.asset_key] | join(" ")' 2>/dev/null || true)
  [[ " $found " == *" fleet-http:$HTTPS_DEVICE "* && " $found " == *" fleet-mqtt:$MQTT_DEVICE "* ]] && break
  sleep 2
done
[[ " $found " == *" fleet-http:$HTTPS_DEVICE "* ]] || fail "the HTTPS device's fix never reached the query API (saw: $found)"
[[ " $found " == *" fleet-mqtt:$MQTT_DEVICE "* ]] || fail "the MQTT device's fix never reached the query API (saw: $found)"
ok "both devices' fixes reached the query API: over HTTPS through the gateway, over MQTT through the broker and the bridge"

ready=$(docker run --rm --network kind --entrypoint node "majid-services:$TAG" -e "
  fetch('http://$node_ip:$health_port/readyz', { signal: AbortSignal.timeout(5000) })
    .then(async (r) => console.log(r.status, await r.text())).catch((e) => console.log('error', e.message));" 2>/dev/null)
[[ "$ready" == 200* ]] || fail "the gateway's health port answered: $ready"
ok "the gateway's health port answers /readyz from outside, as the NLB and Route 53 ask it"
