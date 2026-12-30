#!/usr/bin/env bash
# Renders vault-values.yaml.tftpl (terraform console, no providers needed) and checks
# that it is YAML whose Raft settings join all three servers over TLS and unseal with
# KMS. With VAULT_CHART_CHECK=1 (CI) it also renders the hashicorp/vault chart at
# the pinned version with those values and validates the manifests. Run by
# scripts/deploy-check.sh.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
(cd "$out" && echo "templatefile(\"$here/vault-values.yaml.tftpl\", {region = \"eu-central-1\", kms_key_id = \"1234abcd-12ab-34cd-56ef-1234567890ab\", replicas = 3})" |
  timeout 60 terraform console) | sed '1d;$d' > "$out/values.yaml"
python3 - "$out/values.yaml" <<'PY'
import sys, yaml
v = yaml.safe_load(open(sys.argv[1]))
cfg = v["server"]["ha"]["raft"]["config"]
assert v["global"]["tlsDisable"] is False, "Vault must take TLS"
assert cfg.count("retry_join") == 3, "every server joins the other two"
assert 'seal "awskms"' in cfg and "1234abcd" in cfg, "KMS auto-unseal"
assert "tls_cert_file" in cfg and "leader_ca_cert_file" in cfg
PY
echo "vault values: render, TLS, three servers joining, KMS unseal"
if [ "${VAULT_CHART_CHECK:-}" = 1 ]; then
  version=$(awk '/variable "vault_chart_version"/ { on = 1 } on && /default/ { gsub(/"/, "", $3); print $3; exit }' "$here/variables.tf")
  helm template vault vault --repo https://helm.releases.hashicorp.com --version "$version" -n vault -f "$out/values.yaml" |
    kubeconform -strict -summary -schema-location default -
  echo "vault chart $version: renders with these values and validates"
fi
