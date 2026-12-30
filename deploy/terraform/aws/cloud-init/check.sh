#!/usr/bin/env bash
# Renders the stores' boot scripts with sample values (terraform console, no
# providers or cloud account needed) and checks them: bash -n, and shellcheck when
# it is installed. Run by scripts/deploy-check.sh.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
vars='{secret_arn = "arn:aws:secretsmanager:eu-central-1:000000000000:secret:majid-staging/stores", region = "eu-central-1", volume_id = "vol-0123456789abcdef0", pg_major = 16, vpc_cidr = "10.40.0.0/16", version = "24.8"}'
for t in timescaledb clickhouse; do
  # The console prints a multi-line string between <<EOT and EOT.
  (cd "$out" && echo "templatefile(\"$here/$t.sh.tftpl\", $vars)" | timeout 60 terraform console) | sed '1d;$d' > "$out/$t.sh"
  bash -n "$out/$t.sh"
  if command -v shellcheck >/dev/null; then shellcheck -S warning "$out/$t.sh"; fi
  echo "cloud-init: $t renders and checks"
done
