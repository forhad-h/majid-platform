# shellcheck shell=bash
# shellcheck disable=SC2034  # pf, tf and pki are for the script that sources this.
# Vault as deploy/terraform/aws installs it, on a kind cluster, for the kind checks
# (scripts/vault-kind.sh, scripts/prod-dry-run-kind.sh). Source it with ROOT (the
# repository), WORK (a work directory), NS (the platform's namespace) set and ok and
# fail defined, then:
#   vault_kind_up        the chart at Terraform's version and values (three Raft
#                        servers over TLS from a throwaway store CA; unsealed by
#                        hand, there's no KMS on kind), the vault-ca Secret in NS;
#                        sets VAULT_TOKEN, pki
#   vault_kind_forward   a port-forward to the active server on 18200 (pf) and a
#                        copy of deploy/terraform/vault-config with a local backend (tf)
#   vault_kind_apply ENVIRONMENT DATABASE_ADDRESS ADMIN_PASSWORD USER_TTL USER_MAX_TTL
#                        applies vault-config for NS

vault() { kubectl -n vault exec "$1" -- env VAULT_TOKEN="${VAULT_TOKEN:-}" vault "${@:2}"; }
# "sealed False", "sealed True", "unsealed True" or "down" (vault status exits 2 while sealed).
status() {
  local out
  out=$(vault "$1" status -format=json 2>/dev/null || true)
  python3 -c 'import json,sys; s=json.loads(sys.argv[1]); print("sealed" if s["sealed"] else "unsealed", s.get("initialized"))' "$out" 2>/dev/null || echo down
}

vault_kind_up() {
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
}

vault_kind_forward() {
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
  sleep 3
  tf=$WORK/vault-config
  mkdir -p "$tf"
  cp deploy/terraform/vault-config/*.tf "$tf/"
  cat > "$tf/backend_override.tf" <<'TF'
terraform {
  backend "local" {}
}
TF
}

vault_kind_apply() {
  export VAULT_ADDR=https://127.0.0.1:18200 VAULT_CACERT=$pki/ca.crt VAULT_TOKEN
  (cd "$tf" && terraform init -input=false >/dev/null && terraform apply -input=false -auto-approve -no-color \
    -var environment="$1" -var namespace="$NS" -var "database_address=$2" -var database_admin_password="$3" \
    -var database_user_ttl="$4" -var database_user_max_ttl="$5" >"$WORK/apply.log" 2>&1) ||
    { tail -30 "$WORK/apply.log" >&2; fail "terraform apply of vault-config"; }
  ok "vault-config applied: $(grep -o 'Apply complete.*' "$WORK/apply.log")"
}
