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
#   - a pod of another namespace is refused, and the audit log shows the sign-ins;
#   - each pod signs in to TimescaleDB as a user Vault issued for it, Vault has
#     rotated its own database password, and when the writer's user nears the end
#     of its lease the agent fetches a new one, the writer restarts with it, the old
#     user is dropped, and fixes still go in.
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
# root token (an operator's token in production), state kept locally. The
# port-forward goes to the active server (the chart's vault-active Service), so no
# request goes through a standby.
for _ in $(seq 1 30); do
  [[ -n $(kubectl -n vault get endpoints vault-active -o jsonpath='{.subsets[*].addresses[*].ip}' 2>/dev/null) ]] && break
  sleep 2
done
kubectl -n vault port-forward svc/vault-active 18200:8200 >/dev/null 2>&1 &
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
# Vault issues database users (vault-config's database_address): it signs in to the
# release's TimescaleDB as `vault`, made here as an operator makes it (cloud-init
# does in AWS). On kind majid is a superuser, and only a superuser may hand out a
# superuser's membership, so vault is one here too; in AWS it has CREATEROLE and
# admin of majid only. Vault rotates its password at once.
kubectl -n "$NS" exec "$RELEASE-timescaledb-0" -- psql -U majid -d majid -v ON_ERROR_STOP=1 -tAc \
  "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vault') THEN CREATE ROLE vault LOGIN SUPERUSER PASSWORD 'vault-kind'; END IF; END \$\$" >/dev/null ||
  fail "could not create the vault database role"
# Vault reaches the in-cluster TimescaleDB only if the release lets it in.
helm upgrade "$RELEASE" deploy/helm/majid -n "$NS" --reuse-values -f - --wait --timeout 5m <<'YAML' >/dev/null || fail "letting Vault reach TimescaleDB"
networkPolicy:
  databaseFrom:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: vault } }
YAML
# Short leases, so a user's whole life (renewals, a new user, the old one dropped)
# fits in the check: 60 s leases, 180 s at most.
USER_TTL=60
USER_MAX_TTL=180
export VAULT_ADDR=https://127.0.0.1:18200 VAULT_CACERT=$pki/ca.crt VAULT_TOKEN
(cd "$tf" && terraform init -input=false >/dev/null && terraform apply -input=false -auto-approve -no-color \
  -var environment="$ENVIRONMENT" -var namespace="$NS" \
  -var "database_address=$RELEASE-timescaledb.$NS.svc:5432/majid?sslmode=disable" -var database_admin_password=vault-kind \
  -var database_user_ttl=$USER_TTL -var database_user_max_ttl=$USER_MAX_TTL >"$WORK/apply.log" 2>&1) ||
  { tail -30 "$WORK/apply.log" >&2; fail "terraform apply of vault-config"; }
ok "vault-config applied: $(grep -o 'Apply complete.*' "$WORK/apply.log")"
psql_majid() { kubectl -n "$NS" exec "$RELEASE-timescaledb-0" -- psql -U majid -d majid -tAc "$1"; }
# The database container trusts its own local connections, so the old password is
# tried over the network, from a pod of the release.
kubectl -n "$NS" run vault-pw-probe --image="majid-services:$TAG" --image-pull-policy=IfNotPresent --restart=Never --rm -i --quiet \
  --labels="app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/name=vault-pw-probe" --command -- node -e "
    const pg = require('pg');
    const c = new pg.Client('postgres://vault:vault-kind@$RELEASE-timescaledb:5432/majid');
    c.connect().then(() => process.exit(3), (e) => process.exit(/password authentication failed/.test(e.message) ? 0 : 4));" >/dev/null 2>&1 ||
  fail "Vault's first database password still works (rotate-root did not run?)"
ok "Vault signs in to TimescaleDB as vault and rotated that role's password, which now only Vault knows"

# The injector must answer before the release's pods are made again, or they start
# without an agent (its webhook fails open).
kubectl -n vault rollout status deploy/vault-agent-injector --timeout=300s >/dev/null || fail "the agent injector did not become ready"

# The operator writes the other secrets (never Terraform): the in-cluster stores'.
vault vault-0 kv put "secret/majid/$ENVIRONMENT" CLICKHOUSE_PASSWORD=majid >/dev/null || fail "kv put"

# The release on Vault: the agent signs in with the pod's service account and writes
# the env file, with a database user of the pod's own; no Secret. The prod overlay's
# annotations (CA from vault-ca) and egress rule to the vault namespace. The
# in-cluster broker's admin API needs a Secret, so it is off here (production uses
# an external broker).
helm upgrade "$RELEASE" deploy/helm/majid -n "$NS" \
  --set image.tag="$TAG" --set webImage.tag="$TAG" \
  --set web.oidc.issuer=https://sso.example.test/realms/majid \
  --set secrets.vault.enabled=true --set secrets.vault.path="secret/data/majid/$ENVIRONMENT" \
  --set secrets.vault.database.role=majid --set secrets.vault.database.address="$RELEASE-timescaledb:5432/majid" \
  --set-string 'secrets.vault.annotations.vault\.hashicorp\.com/tls-secret=vault-ca' \
  --set-string 'secrets.vault.annotations.vault\.hashicorp\.com/ca-cert=/vault/tls/ca.crt' \
  -f - --wait --wait-for-jobs --timeout 10m <<'YAML' >/dev/null || fail "the release did not become ready on Vault"
networkPolicy:
  databaseFrom:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: vault } }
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
kubectl -n "$NS" exec "$gw" -c ingest-gateway -- sh -c 'grep -q "^export DATABASE_URL=\"postgres://v-kubernet" /vault/secrets/env' ||
  fail "the gateway's /vault/secrets/env has no Vault-issued DATABASE_URL"
ok "release on Vault: every pod ready with its secrets from the agent, no Kubernetes Secret"
issued=$(psql_majid "SELECT count(DISTINCT usename) FROM pg_stat_activity WHERE usename LIKE 'v-kubernet%'")
[[ ${issued:-0} -ge 2 ]] || fail "the services don't sign in with Vault-issued users ($issued seen)"
own=$(psql_majid "SELECT count(*) FROM pg_stat_activity WHERE usename = 'majid' AND application_name = 'majid'")
[[ ${own:-1} == 0 ]] || fail "$own service connections still sign in as majid"
ok "database users: the services sign in as $issued users Vault issued, none as majid"
# The sidecar carries on with the user the init container fetched, so services
# don't restart on their way up. One may: when the sidecar's first renewal of
# the cached lease fails (Vault timed out under the start-up load of every pod
# at once on kind), it fetches a new user and that service restarts once.
# Without the cache every service restarted.
pods=$(kubectl -n "$NS" get pods -l "app.kubernetes.io/instance=$RELEASE" --field-selector=status.phase=Running -o json |
  jq '[.items[] | select(.metadata.annotations["vault.hashicorp.com/agent-inject"] == "true")
    | { name: .metadata.name, restarts: ([.status.containerStatuses[].restartCount] | add) }]')
total=$(jq length <<<"$pods")
restarted=$(jq -r '[.[] | select(.restarts > 0) | .name] | join(" ")' <<<"$pods")
count=$(wc -w <<<"$restarted")
[[ $(jq '[.[] | select(.restarts > 1)] | length' <<<"$pods") == 0 ]] || fail "a service restarted more than once on its way up: $(jq -c '[.[] | select(.restarts > 1)]' <<<"$pods")"
[[ $count -le 1 ]] || fail "$count of $total services restarted on their way up: $restarted (the sidecar fetched a new database user)"
ok "services on their way up: $((total - count)) of $total kept the init container's database user${restarted:+, $restarted restarted once}"

# A fix still goes through: the writer reads DATABASE_URL from Vault.
# (A port-forward ends when its pod's container restarts, as each does when its
# database user is rotated, so both are opened again when a request fails.)
pf1="" pf2=""
forward() {
  kill $pf1 $pf2 2>/dev/null || true
  kubectl -n "$NS" port-forward "svc/$RELEASE-ingest-gateway" 18080:8080 >/dev/null 2>&1 &
  pf1=$!
  kubectl -n "$NS" port-forward "svc/$RELEASE-query-api" 18090:8090 >/dev/null 2>&1 &
  pf2=$!
  sleep 3
}
trap 'kill $pf $pf1 $pf2 2>/dev/null || true' EXIT
forward
send_fix() {
  local body
  body="{\"source\":\"vault-kind\",\"external_id\":\"$1\",\"asset_type\":\"vehicle\",\"ts\":\"$2\",\"lat\":47.37,\"lon\":8.54}"
  for _ in 1 2 3 4 5; do
    curl -fsS -X POST localhost:18080/v1/telemetry -H 'content-type: application/json' -d "$body" >/dev/null 2>&1 && return 0
    sleep 2; forward
  done
  return 1
}
ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
send_fix van-v "$ts" || fail "gateway refused the fix"
latest() {
  curl -fsS "localhost:18090/v1/assets/latest?bbox=8.5,47.3,8.6,47.4" 2>/dev/null && return 0
  forward
  curl -fsS "localhost:18090/v1/assets/latest?bbox=8.5,47.3,8.6,47.4" 2>/dev/null || true
}
for _ in $(seq 1 30); do
  grep -q '"asset_key":"vault-kind:van-v"' <<<"$(latest)" && break
  sleep 2
done
grep -q '"asset_key":"vault-kind:van-v"' <<<"$(latest)" || fail "the fix never reached the query API"
ok "a fix went from the gateway to the query API with the database password from Vault"

# Only the release's namespace may sign in as role majid.
kubectl create namespace vault-outsider --dry-run=client -o yaml | kubectl apply -f - >/dev/null
# (A new namespace's default service account appears a moment after it.)
for _ in $(seq 1 30); do kubectl -n vault-outsider get serviceaccount default >/dev/null 2>&1 && break; sleep 1; done
outsider_token=$(kubectl -n vault-outsider create token default)
if vault vault-0 write -format=json auth/kubernetes/login role=majid jwt="$outsider_token" >/dev/null 2>&1; then
  fail "a service account of another namespace signed in as role majid"
fi
insider_token=$(kubectl -n "$NS" create token default)
VAULT_TOKEN='' vault vault-0 write -format=json auth/kubernetes/login role=majid jwt="$insider_token" >/dev/null || fail "the release's service account could not sign in"
kubectl delete namespace vault-outsider --wait=false >/dev/null
ok "role majid: the release's service account signs in, another namespace's is refused"

# Rotation: before a user's lease reaches its maximum, the writer's agent fetches a
# new user and rewrites the env file; the writer sees it and restarts with it, and
# the old user is dropped when its lease ends. Fixes keep going in.
writer=$(kubectl -n "$NS" get pod -l "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/name=telemetry-writer" \
  --sort-by=.metadata.creationTimestamp -o jsonpath='{.items[-1:].metadata.name}')
env_user() { kubectl -n "$NS" exec "$writer" -c telemetry-writer -- sh -c 'sed -n "s#^export DATABASE_URL=\"postgres://\([^:]*\):.*#\1#p" /vault/secrets/env' 2>/dev/null; }
restarts() { kubectl -n "$NS" get pod "$writer" -o jsonpath='{.status.containerStatuses[?(@.name=="telemetry-writer")].restartCount}'; }
first_user=$(env_user)
first_restarts=$(restarts)
[[ $first_user == v-kubernet* ]] || fail "the writer's env file has no Vault-issued user ($first_user)"
# (The writer opens database connections only when it has fixes to store, so the
# new user's sessions show up with the fix sent below.)
rotated() { [[ $(env_user) != "$first_user" && $(restarts) -gt $first_restarts ]]; }
waited=0
until rotated; do
  sleep 5; waited=$((waited + 5))
  [[ $waited -le $((USER_MAX_TTL + 120)) ]] || { kubectl -n "$NS" logs "$writer" -c telemetry-writer --tail=20 >&2 || true; fail "the writer never moved to a new database user"; }
done
second_user=$(env_user)
ok "rotation: $waited s in, the writer's agent fetched a new user and the writer restarted with it ($(restarts) restart)"
gone() { [[ -z $(psql_majid "SELECT 1 FROM pg_roles WHERE rolname = '$first_user'") ]]; }
for _ in $(seq 1 60); do gone && break; sleep 5; done
gone || fail "the writer's first database user still exists after its lease ended"
ts=$(date -u -d "+1 second" +%Y-%m-%dT%H:%M:%SZ)
send_fix van-r "$ts" || fail "gateway refused the fix after the rotation"
for _ in $(seq 1 30); do grep -q '"asset_key":"vault-kind:van-r"' <<<"$(latest)" && break; sleep 2; done
grep -q '"asset_key":"vault-kind:van-r"' <<<"$(latest)" || fail "a fix after the rotation never reached the query API"
[[ -n $(psql_majid "SELECT 1 FROM pg_roles WHERE rolname = '$second_user'") ]] || fail "the writer's second database user does not exist"
ok "rotation: the first user was dropped when its lease ended, and a fix went through as the second ($second_user)"

logins=$(kubectl -n vault exec vault-0 -- sh -c 'grep -c "\"path\":\"auth/kubernetes/login\"" /vault/audit/vault_audit.log' || true)
[[ ${logins:-0} -gt 0 ]] || fail "the audit log has no Kubernetes sign-ins"
ok "audit log: $logins Kubernetes sign-in entries"
