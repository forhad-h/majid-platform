#!/usr/bin/env bash
# Renders the stores' boot scripts with sample values (terraform console, no
# providers or cloud account needed) and checks them: bash -n, and shellcheck when
# it is installed. Run by scripts/deploy-check.sh.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# CLOUD_INIT_OUT keeps the rendered scripts in that directory, to read them.
if [ -n "${CLOUD_INIT_OUT:-}" ]; then
  out=$CLOUD_INIT_OUT
  mkdir -p "$out"
else
  out=$(mktemp -d)
  trap 'rm -rf "$out"' EXIT
fi
common='secret_arn = "arn:aws:secretsmanager:eu-central-1:000000000000:secret:majid-staging/stores", region = "eu-central-1", volume_id = "vol-0123456789abcdef0", pg_major = 16, vpc_cidr = "10.40.0.0/16", version = "24.8"'
keepers='keepers = ["clickhouse-1.majid-staging.internal", "clickhouse-2.majid-staging.internal", "keeper-3.majid-staging.internal"]'
check() {
  local t=$1 name=$2 vars=$3
  # The console prints a multi-line string between <<EOT and EOT.
  (cd "$out" && echo "templatefile(\"$here/$t.sh.tftpl\", {$common, $vars})" | timeout 60 terraform console) | sed '1d;$d' > "$out/$name.sh"
  bash -n "$out/$name.sh"
  if command -v shellcheck >/dev/null; then shellcheck -S warning "$out/$name.sh"; fi
  echo "cloud-init: $name renders and checks"
}
check timescaledb timescale-primary 'node = "timescale", role = "primary", primary_host = "timescale.majid-staging.internal"'
check timescaledb timescale-replica 'node = "timescale_replica", role = "replica", primary_host = "timescale.majid-staging.internal"'
check clickhouse clickhouse-1 "node = \"clickhouse_1\", host = \"clickhouse-1.majid-staging.internal\", replica = \"clickhouse-1\", server_id = 1, $keepers"
check keeper keeper-3 "node = \"keeper_3\", server_id = 3, $keepers"
# The rendered Keeper settings list all three voters.
grep -q '<server><id>3</id><hostname>keeper-3.majid-staging.internal</hostname>' "$out/clickhouse-1.sh"
