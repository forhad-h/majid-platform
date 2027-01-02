#!/usr/bin/env bash
# The gateway as the production settings run it (deploy/kustomize/overlays/prod:
# services.ingest-gateway.mtls, healthPort, servicePort), on the kind cluster from
# scripts/kind-demo.sh: its own mTLS listener with the certificates mounted from a
# Secret, reached from outside the cluster through a NodePort standing in for the
# NLB. Checks:
#   - the gateway becomes ready with mTLS on (its probes use the plain health port);
#   - a registered device with a certificate from the device CA, pinned, gets its
#     fix accepted, and the fix reaches the query API;
#   - a certificate from the CA whose device isn't registered is refused (403);
#   - a client without a certificate doesn't get past the handshake;
#   - the health port answers /readyz in plain HTTP from outside, as Route 53 asks it;
#   - the gateway's certificate is rotated by replacing the Secret's contents: the
#     gateway serves the new one without a restart, and a device posting all the
#     while never gets an error.
#
#   scripts/kind-demo.sh && scripts/gateway-mtls-kind.sh
#
# Needs docker, kind, helm, kubectl and openssl. Leaves the release's gateway on mTLS.
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=${KIND_CLUSTER:-majid}
RELEASE=${RELEASE:-majid}
NS=${RELEASE_NAMESPACE:-default}
TAG=${IMAGE_TAG:-dev}
PKI=.tmp/pki
WORK=.tmp/gateway-mtls-kind
mkdir -p "$WORK"
DEVICE=kind-van-https
STRANGER=kind-van-unregistered

fail() {
  echo "gateway mtls kind: FAIL: $*" >&2
  kubectl -n "$NS" get pods -l app.kubernetes.io/name=ingest-gateway -o wide >&2 || true
  kubectl -n "$NS" describe pods -l app.kubernetes.io/name=ingest-gateway 2>/dev/null | grep -A6 '^Events:' >&2 || true
  kubectl -n "$NS" logs -l app.kubernetes.io/name=ingest-gateway --tail=20 --prefix >&2 || true
  exit 1
}
ok() { echo "gateway mtls kind: ok: $*"; }
# Any command that fails without its own message names itself.
trap 'fail "line $LINENO failed: $BASH_COMMAND"' ERR
kubectl config use-context "kind-$CLUSTER" >/dev/null

# kind-demo's Secret has the layout the chart asks for: tls.crt and tls.key (the
# gateway's certificate for localhost, from scripts/dev-pki.sh) and ca.crt (the
# device CA).
kubectl -n "$NS" get secret majid-device-certs >/dev/null || fail "no majid-device-certs Secret (run scripts/kind-demo.sh first)"
# The kind node has little CPU left by now, so the new gateway pod replaces the old
# one rather than starting beside it, with small requests.
kubectl -n "$NS" scale "deploy/$RELEASE-ingest-gateway" --replicas=0 >/dev/null
kubectl -n "$NS" wait --for=delete pod -l app.kubernetes.io/name=ingest-gateway --timeout=120s >/dev/null 2>&1 || true
helm upgrade "$RELEASE" deploy/helm/majid -n "$NS" --reuse-values \
  --set services.ingest-gateway.resources.requests.cpu=20m --set services.ingest-gateway.resources.requests.memory=128Mi \
  --set services.ingest-gateway.resources.limits.memory=768Mi \
  --set services.ingest-gateway.mtls.enabled=true --set services.ingest-gateway.mtls.certSecret=majid-device-certs \
  --set services.ingest-gateway.healthPort=9080 --set services.ingest-gateway.servicePort=8443 \
  --set services.ingest-gateway.serviceType=NodePort >/dev/null || fail "helm upgrade with mTLS"
kubectl -n "$NS" scale "deploy/$RELEASE-ingest-gateway" --replicas=1 >/dev/null
kubectl -n "$NS" rollout status "deploy/$RELEASE-ingest-gateway" --timeout=5m >/dev/null || fail "the gateway did not become ready with mTLS on"
ok "the gateway is ready with mTLS on (probes on the plain health port)"

node_ip=$(docker inspect "$CLUSTER-control-plane" -f '{{with index .NetworkSettings.Networks "kind"}}{{.IPAddress}}{{end}}')
port=$(kubectl -n "$NS" get svc "$RELEASE-ingest-gateway" -o jsonpath='{.spec.ports[?(@.name=="http")].nodePort}')
health=$(kubectl -n "$NS" get svc "$RELEASE-ingest-gateway" -o jsonpath='{.spec.ports[?(@.name=="health")].nodePort}')
[[ -n "$node_ip" && -n "$port" && -n "$health" ]] || fail "could not find the node's address and the gateway's node ports"

# Two device certificates from the CA: one registered and pinned, one not.
for d in "$DEVICE" "$STRANGER"; do [[ -f "$PKI/devices/$d.crt" ]] || scripts/dev-pki.sh device "$d" >/dev/null; done
pin=$(openssl x509 -in "$PKI/devices/$DEVICE.crt" -noout -fingerprint -sha256 | cut -d= -f2)
kubectl -n "$NS" exec "deploy/$RELEASE-ingest-gateway" -c ingest-gateway -- sh -c \
  "[ -f /vault/secrets/env ] && . /vault/secrets/env; exec node --import tsx services/ingest-gateway/src/cli/devices.ts add $DEVICE --source fleet-http --pin $pin --actor kind-mtls" >/dev/null ||
  fail "could not register $DEVICE"

# A client outside the cluster, on the kind network: HTTPS with or without a
# device certificate; prints the status code, or "handshake" when TLS failed.
post() { # device-or-empty -> status
  # As this user, who owns the keys (readable by their owner only).
  docker run --rm --network kind --user "$(id -u):$(id -g)" -v "$PWD/$PKI:/pki:ro" --entrypoint node "majid-services:$TAG" -e "
    const fs = require('fs'), https = require('https');
    const who = '${1:-}';
    const req = https.request({ host: '$node_ip', port: $port, path: '/v1/telemetry', method: 'POST', servername: 'localhost',
      ca: fs.readFileSync('/pki/device-ca.crt'), headers: { 'content-type': 'application/json' },
      ...(who ? { cert: fs.readFileSync('/pki/devices/' + who + '.crt'), key: fs.readFileSync('/pki/devices/' + who + '.key') } : {}),
      timeout: 10000 }, (res) => { res.resume(); console.log(res.statusCode); });
    req.on('error', () => console.log('handshake'));
    req.on('timeout', () => { console.log('timeout'); req.destroy(); });
    req.end(JSON.stringify({ ts: new Date().toISOString(), lat: 47.39, lon: 8.52 }));" 2>"$WORK/post.err" || {
    echo "client failed: $(tail -1 "$WORK/post.err")"
  }
}

code=""
for _ in $(seq 1 10); do code=$(post "$DEVICE"); [[ "$code" == 202 ]] && break; sleep 2; done
[[ "$code" == 202 ]] || fail "the registered device's fix got $code, not 202"
ok "a registered, pinned device's fix is accepted over mTLS from outside the cluster"
[[ "$(post "$STRANGER")" == 403 ]] || fail "a certificate whose device isn't registered was not refused with 403"
ok "a certificate from the CA whose device isn't registered is refused (403)"
[[ "$(post "")" == handshake ]] || fail "a client without a certificate got past the handshake"
ok "a client without a certificate doesn't get past the handshake"

ready=$(docker run --rm --network kind --entrypoint node "majid-services:$TAG" -e "
  fetch('http://$node_ip:$health/readyz', { signal: AbortSignal.timeout(5000) })
    .then(async (r) => console.log(r.status, await r.text())).catch((e) => console.log('error', e.message));" 2>/dev/null)
[[ "$ready" == 200* ]] || fail "the health port answered: $ready"
ok "the health port answers /readyz in plain HTTP from outside ($ready)"

kubectl -n "$NS" port-forward "svc/$RELEASE-query-api" 18090:8090 >/dev/null 2>&1 &
pf=$!
trap 'kill $pf 2>/dev/null || true' EXIT
found=""
for _ in $(seq 1 30); do
  found=$(curl -fsS "http://127.0.0.1:18090/v1/assets/latest?bbox=8.5,47.3,8.6,47.4" 2>/dev/null || true)
  grep -q "\"asset_key\":\"fleet-http:$DEVICE\"" <<<"$found" && break
  sleep 2
done
grep -q "\"asset_key\":\"fleet-http:$DEVICE\"" <<<"$found" || fail "the device's fix never reached the query API"
ok "the device's fix reached the query API as fleet-http:$DEVICE"

# Rotation: a new gateway certificate in the same Secret. A device keeps posting,
# a new connection each time, and notes the certificate it got; the kubelet
# updates the mount within about a minute and the gateway reads the files every
# 10 s. It must move to the new certificate with no failed request and no restart.
scripts/dev-pki.sh server gateway-next >/dev/null
old_fp=$(openssl x509 -in "$PKI/gateway.crt" -noout -fingerprint -sha256 | cut -d= -f2)
new_fp=$(openssl x509 -in "$PKI/gateway-next.crt" -noout -fingerprint -sha256 | cut -d= -f2)
pods_before=$(kubectl -n "$NS" get pods -l app.kubernetes.io/name=ingest-gateway -o jsonpath='{range .items[*]}{.metadata.name}={.status.containerStatuses[0].restartCount} {end}')
docker rm -f gateway-rotation-van >/dev/null 2>&1 || true
docker run -d --name gateway-rotation-van --network kind --user "$(id -u):$(id -g)" -v "$PWD/$PKI:/pki:ro" --entrypoint node "majid-services:$TAG" -e "
  const fs = require('fs'), https = require('https');
  const opts = { host: '$node_ip', port: $port, path: '/v1/telemetry', method: 'POST', servername: 'localhost', agent: false,
    ca: fs.readFileSync('/pki/device-ca.crt'), cert: fs.readFileSync('/pki/devices/$DEVICE.crt'), key: fs.readFileSync('/pki/devices/$DEVICE.key'),
    headers: { 'content-type': 'application/json' }, timeout: 10000 };
  const end = Date.now() + 240000;
  const once = () => {
    if (Date.now() > end) return;
    const req = https.request(opts, (res) => { const fp = res.socket.getPeerCertificate().fingerprint256 || '-'; res.resume();
      res.on('end', () => { console.log(res.statusCode, fp); setTimeout(once, 500); }); });
    req.on('error', (e) => { console.log('error', e.code || e.message); setTimeout(once, 500); });
    req.end(JSON.stringify({ ts: new Date().toISOString(), lat: 47.39, lon: 8.52 }));
  };
  once();" >/dev/null
sleep 5
kubectl -n "$NS" create secret generic majid-device-certs --dry-run=client -o yaml \
  --from-file=ca.crt="$PKI/device-ca.crt" --from-file=tls.crt="$PKI/gateway-next.crt" --from-file=tls.key="$PKI/gateway-next.key" |
  kubectl apply -f - >/dev/null
rotated_at=$SECONDS
for _ in $(seq 1 90); do grep -q " $new_fp\$" <<<"$(docker logs gateway-rotation-van 2>&1)" && break; sleep 2; done
docker stop -t 1 gateway-rotation-van >/dev/null 2>&1 || true
log=$(docker logs gateway-rotation-van 2>&1)
docker rm -f gateway-rotation-van >/dev/null 2>&1 || true
grep -q " $new_fp\$" <<<"$log" || { tail -5 <<<"$log" >&2; fail "the gateway never served the new certificate"; }
grep -q " $old_fp\$" <<<"$log" || fail "the device never saw the old certificate (the check started too late)"
bad=$(grep -vc "^202 " <<<"$log" || true)
[[ "$bad" == 0 ]] || { grep -v "^202 " <<<"$log" | head -5 >&2; fail "$bad requests failed during the rotation"; }
# Once on the new certificate, never back on the old one.
first_new=$(grep -n " $new_fp\$" <<<"$log" | head -1 | cut -d: -f1)
! grep -q " $old_fp\$" <<<"$(tail -n +"$first_new" <<<"$log")" || fail "the gateway went back to the old certificate"
pods_after=$(kubectl -n "$NS" get pods -l app.kubernetes.io/name=ingest-gateway -o jsonpath='{range .items[*]}{.metadata.name}={.status.containerStatuses[0].restartCount} {end}')
[[ "$pods_after" == "$pods_before" ]] || fail "the gateway restarted or was replaced during the rotation ($pods_before -> $pods_after)"
grep -q "gateway certificates reloaded" <<<"$(kubectl -n "$NS" logs -l app.kubernetes.io/name=ingest-gateway -c ingest-gateway --tail=200)" ||
  fail "the gateway's log doesn't say it reloaded its certificates"
ok "certificate rotated by replacing the Secret: served after $((SECONDS - rotated_at)) s, $(grep -c '^202 ' <<<"$log") requests all accepted, no restart"
