#!/usr/bin/env bash
# Vault for real on the kind cluster from scripts/kind-demo.sh (ADR 0014, update of
# 2026-12-30): the hashicorp/vault chart at the version deploy/terraform/aws pins,
# with the values Terraform renders (three Raft servers over TLS; no KMS on kind,
# so they're unsealed by hand), then deploy/terraform/vault-config applied to it,
# then the release switched to Vault Agent injection. Checks:
#   - the three servers form one Raft cluster over TLS;
#   - vault-config applies (kv-v2 mount, policy, Kubernetes sign-in, audit log);
#   - the release's pods start with their secrets from Vault, no Kubernetes Secret,
#     and a fix still goes from the gateway to the query API;
#   - a pod of another namespace is refused, and the audit log shows the sign-ins.
#
#   scripts/kind-demo.sh && scripts/vault-kind.sh
#
# Needs docker, kind, helm, kubectl, terraform and openssl. Leaves the release on Vault.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD

CLUSTER=${KIND_CLUSTER:-majid}
RELEASE=${RELEASE:-majid}
NS=${RELEASE_NAMESPACE:-default}
TAG=${IMAGE_TAG:-dev}
ENVIRONMENT=kind
WORK=$ROOT/.tmp/vault-kind
mkdir -p "$WORK"

fail() {
  echo "vault kind: FAIL: $*" >&2
  kubectl -n vault get pods -o wide >&2 || true
  kubectl get pods -o wide >&2 || true
  exit 1
}
ok() { echo "vault kind: ok: $*"; }
kubectl config use-context "kind-$CLUSTER" >/dev/null

# The chart, at the version Terraform installs (from its GitHub release: the same
# chart the Helm repository serves).
version=$(awk '/variable "vault_chart_version"/ { on = 1 } on && /default/ { gsub(/"/, "", $3); print $3; exit }' deploy/terraform/aws/variables.tf)
if [[ ! -f $WORK/vault-helm-$version/Chart.yaml ]]; then
  curl -fsSL "https://github.com/hashicorp/vault-helm/archive/refs/tags/v$version.tar.gz" | tar xz -C "$WORK"
fi

# Certificates: a throwaway CA standing in for the stores' CA, and a server
# certificate with the names vault.tf gives it.
pki=$WORK/pki
mkdir -p "$pki"
if [[ ! -f $pki/tls.crt ]]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=majid kind store CA" -keyout "$pki/ca.key" -out "$pki/ca.crt" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=vault.vault.svc" -keyout "$pki/tls.key" -out "$pki/tls.csr" 2>/dev/null
  names="DNS:vault,DNS:vault.vault,DNS:vault.vault.svc,DNS:vault.vault.svc.cluster.local,DNS:*.vault-internal,DNS:*.vault-internal.vault.svc.cluster.local"
  names+=",DNS:vault-0.vault-internal,DNS:vault-1.vault-internal,DNS:vault-2.vault-internal,IP:127.0.0.1"
  openssl x509 -req -in "$pki/tls.csr" -CA "$pki/ca.crt" -CAkey "$pki/ca.key" -CAcreateserial -days 2 \
    -extfile <(printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth,clientAuth\n' "$names") -out "$pki/tls.crt" 2>/dev/null
fi
kubectl create namespace vault --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n vault create secret generic vault-tls --dry-run=client -o yaml \
  --from-file=tls.crt="$pki/tls.crt" --from-file=tls.key="$pki/tls.key" --from-file=ca.crt="$pki/ca.crt" | kubectl apply -f - >/dev/null
kubectl -n "$NS" create secret generic vault-ca --dry-run=client -o yaml --from-file=ca.crt="$pki/ca.crt" | kubectl apply -f - >/dev/null

# The values Terraform renders, without the KMS seal.
(cd "$WORK" && echo "templatefile(\"$ROOT/deploy/terraform/aws/vault-values.yaml.tftpl\", {region = \"\", kms_key_id = \"\", replicas = 3})" |
  timeout 60 terraform console) | sed '1d;$d' > "$WORK/values.yaml"
# kind has one node, so the chart's rule of one server (and one injector) per node
# is dropped here; EKS spreads them over three.
helm upgrade --install vault "$WORK/vault-helm-$version" -n vault -f "$WORK/values.yaml" \
  --set server.dataStorage.size=1Gi --set server.auditStorage.size=1Gi \
  --set server.affinity="" --set injector.affinity="" >/dev/null || fail "helm install of the vault chart"
for i in 0 1 2; do
  for _ in $(seq 1 60); do kubectl -n vault get "pod/vault-$i" >/dev/null 2>&1 && break; sleep 2; done
  kubectl -n vault wait --for=jsonpath='{.status.phase}'=Running "pod/vault-$i" --timeout=300s >/dev/null || fail "vault-$i did not start"
done
ok "vault chart $version installed: three servers, injector, TLS from the store CA"

vault() { kubectl -n vault exec "$1" -- env VAULT_TOKEN="${VAULT_TOKEN:-}" vault "${@:2}"; }
# "sealed False", "sealed True", "unsealed True" or "down" (vault status exits 2 while sealed).
status() {
  local out
  out=$(vault "$1" status -format=json 2>/dev/null || true)
  python3 -c 'import json,sys; s=json.loads(sys.argv[1]); print("sealed" if s["sealed"] else "unsealed", s.get("initialized"))' "$out" 2>/dev/null || echo down
}

# Initialize once (one key share: there is no KMS here) and unseal every server;
# the second and third join the first over TLS (retry_join) before they can unseal.
if [[ $(status vault-0) == *False ]]; then
  vault vault-0 operator init -key-shares=1 -key-threshold=1 -format=json > "$WORK/init.json" || fail "vault operator init"
fi
[[ -s $WORK/init.json ]] || fail "vault is initialized but $WORK/init.json (its unseal key) is gone: delete the vault namespace and run again"
unseal_key=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["unseal_keys_b64"][0])' "$WORK/init.json")
VAULT_TOKEN=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["root_token"])' "$WORK/init.json")
for i in 0 1 2; do
  for _ in $(seq 1 60); do
    [[ $(status "vault-$i") == unsealed* ]] && break
    vault "vault-$i" operator unseal "$unseal_key" >/dev/null 2>&1 || true
    sleep 2
  done
  [[ $(status "vault-$i") == unsealed* ]] || fail "vault-$i did not unseal (raft join over TLS?)"
done
# Joined servers start as non-voters; Raft autopilot promotes them once they have
# been healthy for its stabilization time (10 s by default).
voters() { vault vault-0 operator raft list-peers -format=json 2>/dev/null | python3 -c 'import json,sys; print(sum(1 for s in json.load(sys.stdin)["data"]["config"]["servers"] if s["voter"]))' 2>/dev/null || echo 0; }
for _ in $(seq 1 45); do [[ $(voters) == 3 ]] && break; sleep 2; done
if [[ $(voters) != 3 ]]; then
  vault vault-0 operator raft list-peers >&2 || true
  fail "the Raft cluster has $(voters) voters, not 3"
fi
ok "three Vault servers unsealed, one Raft cluster with three voters over TLS"

# deploy/terraform/vault-config, applied for real through a port-forward with the
# root token (an operator's token in production), state kept locally.
kubectl -n vault port-forward svc/vault 18200:8200 >/dev/null 2>&1 &
pf=$!
trap 'kill $pf 2>/dev/null || true' EXIT
sleep 3
tf=$WORK/vault-config
mkdir -p "$tf"
cp deploy/terraform/vault-config/*.tf "$tf/"
cat > "$tf/backend_override.tf" <<'TF'
terraform {
  backend "local" {}
}
TF
export VAULT_ADDR=https://127.0.0.1:18200 VAULT_CACERT=$pki/ca.crt VAULT_TOKEN
(cd "$tf" && terraform init -input=false >/dev/null && terraform apply -input=false -auto-approve -no-color \
  -var environment="$ENVIRONMENT" -var namespace="$NS" >"$WORK/apply.log" 2>&1) || { tail -30 "$WORK/apply.log" >&2; fail "terraform apply of vault-config"; }
ok "vault-config applied: $(grep -o 'Apply complete.*' "$WORK/apply.log")"

# The injector must answer before the release's pods are made again, or they start
# without an agent (its webhook fails open).
kubectl -n vault rollout status deploy/vault-agent-injector --timeout=300s >/dev/null || fail "the agent injector did not become ready"

# The operator writes the secrets (never Terraform): the in-cluster stores' values.
vault vault-0 kv put "secret/majid/$ENVIRONMENT" \
  DATABASE_URL="postgres://majid:majid@$RELEASE-timescaledb:5432/majid" CLICKHOUSE_PASSWORD=majid >/dev/null || fail "kv put"

# The release on Vault: the agent signs in with the pod's service account and writes
# the env file; no Secret. The prod overlay's annotations (CA from vault-ca) and
# egress rule to the vault namespace. The in-cluster broker's admin API needs a
# Secret, so it is off here (production uses an external broker).
helm upgrade "$RELEASE" deploy/helm/majid -n "$NS" \
  --set image.tag="$TAG" --set webImage.tag="$TAG" \
  --set web.oidc.issuer=https://sso.example.test/realms/majid \
  --set secrets.vault.enabled=true --set secrets.vault.path="secret/data/majid/$ENVIRONMENT" \
  --set-string 'secrets.vault.annotations.vault\.hashicorp\.com/tls-secret=vault-ca' \
  --set-string 'secrets.vault.annotations.vault\.hashicorp\.com/ca-cert=/vault/tls/ca.crt' \
  -f - --wait --wait-for-jobs --timeout 10m <<'YAML' >/dev/null || fail "the release did not become ready on Vault"
networkPolicy:
  egress:
    to:
      - to: [{ namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: vault } } }]
        ports: [{ port: 8200 }]
YAML
secrets=$(kubectl -n "$NS" get secret -l "app.kubernetes.io/instance=$RELEASE" -o name | grep -c -- '-secrets$' || true)
[[ $secrets == 0 ]] || fail "the release still has its Kubernetes Secret"
# The newest gateway pod (one from before the upgrade may still be shutting down).
gw=$(kubectl -n "$NS" get pod -l "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/name=ingest-gateway" \
  --sort-by=.metadata.creationTimestamp -o jsonpath='{.items[-1:].metadata.name}')
grep -qw vault-agent-init <<<"$(kubectl -n "$NS" get pod "$gw" -o jsonpath='{.spec.initContainers[*].name}')" || fail "no Vault Agent in the gateway pod"
kubectl -n "$NS" exec "$gw" -c ingest-gateway -- sh -c 'grep -q "^export DATABASE_URL=\"postgres://" /vault/secrets/env' ||
  fail "the gateway's /vault/secrets/env has no DATABASE_URL"
ok "release on Vault: every pod ready with its secrets from the agent, no Kubernetes Secret"

# A fix still goes through: the writer reads DATABASE_URL from Vault.
kubectl -n "$NS" port-forward "svc/$RELEASE-ingest-gateway" 18080:8080 >/dev/null 2>&1 &
pf1=$!
kubectl -n "$NS" port-forward "svc/$RELEASE-query-api" 18090:8090 >/dev/null 2>&1 &
pf2=$!
trap 'kill $pf $pf1 $pf2 2>/dev/null || true' EXIT
sleep 3
ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
curl -fsS -X POST localhost:18080/v1/telemetry -H 'content-type: application/json' \
  -d "{\"source\":\"vault-kind\",\"external_id\":\"van-v\",\"asset_type\":\"vehicle\",\"ts\":\"$ts\",\"lat\":47.37,\"lon\":8.54}" >/dev/null ||
  fail "gateway refused the fix"
latest() { curl -fsS "localhost:18090/v1/assets/latest?bbox=8.5,47.3,8.6,47.4" 2>/dev/null || true; }
for _ in $(seq 1 30); do
  grep -q '"asset_key":"vault-kind:van-v"' <<<"$(latest)" && break
  sleep 2
done
grep -q '"asset_key":"vault-kind:van-v"' <<<"$(latest)" || fail "the fix never reached the query API"
ok "a fix went from the gateway to the query API with the database password from Vault"

# Only the release's namespace may sign in as role majid.
kubectl create namespace vault-outsider --dry-run=client -o yaml | kubectl apply -f - >/dev/null
outsider_token=$(kubectl -n vault-outsider create token default)
if vault vault-0 write -format=json auth/kubernetes/login role=majid jwt="$outsider_token" >/dev/null 2>&1; then
  fail "a service account of another namespace signed in as role majid"
fi
insider_token=$(kubectl -n "$NS" create token default)
VAULT_TOKEN='' vault vault-0 write -format=json auth/kubernetes/login role=majid jwt="$insider_token" >/dev/null || fail "the release's service account could not sign in"
kubectl delete namespace vault-outsider --wait=false >/dev/null
ok "role majid: the release's service account signs in, another namespace's is refused"

logins=$(kubectl -n vault exec vault-0 -- sh -c 'grep -c "\"path\":\"auth/kubernetes/login\"" /vault/audit/vault_audit.log' || true)
[[ ${logins:-0} -gt 0 ]] || fail "the audit log has no Kubernetes sign-ins"
ok "audit log: $logins Kubernetes sign-in entries"
