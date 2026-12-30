#!/usr/bin/env bash
# Runs the ClickHouse replica pair's settings in containers, as databases.tf would
# deploy them: two ClickHouse servers with the rendered config (embedded Keeper,
# interserver HTTPS) and a standalone Keeper with its rendered config, all with
# certificates from a throwaway CA. Then it makes the Replicated database, runs the
# analytics migrations with replicated engines, and checks that rows written on
# either replica reach the other, also while one replica is down.
#   make terraform-clickhouse-check   (needs Docker and terraform)
set -euo pipefail
cd "$(dirname "$0")/../../../.."
VERSION=24.8
Z=majid-staging.internal
NET=majid-chrep
work=$(mktemp -d)
cleanup() {
  docker rm -f majid-chrep-1 majid-chrep-2 majid-chrep-k >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

CLOUD_INIT_OUT="$work/rendered" deploy/terraform/aws/cloud-init/check.sh >/dev/null
# One heredoc of a rendered script: the settings file it writes to path $1.
block() { awk -v start="cat > $1 <<'CONFIG'" '$0 == start { on = 1; next } on && $0 == "CONFIG" { exit } on' "$2"; }

# A throwaway CA and a certificate for each node, as Terraform makes them.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$work/ca.key" -out "$work/ca.crt" -days 2 -subj "/CN=check CA" 2>/dev/null
for n in clickhouse-1 clickhouse-2 witness-3; do
  mkdir -p "$work/$n"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$work/$n/server.key" -out "$work/$n.csr" -subj "/CN=$n.$Z" 2>/dev/null
  printf 'subjectAltName=DNS:%s.%s,DNS:clickhouse.%s\nextendedKeyUsage=serverAuth,clientAuth\n' "$n" "$Z" "$Z" > "$work/$n.ext"
  openssl x509 -req -in "$work/$n.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial -out "$work/$n/server.crt" -days 2 -extfile "$work/$n.ext" 2>/dev/null
  cp "$work/ca.crt" "$work/$n/ca.crt"
  chmod 644 "$work/$n"/*
done

# The rendered settings, with the data paths of the container images and no S3 credentials block.
for n in 1 2; do
  block /etc/clickhouse-server/config.d/majid.xml "$work/rendered/clickhouse-1.sh" |
    sed -e "s#/data/clickhouse/#/var/lib/clickhouse/#g" -e "s#<replica>clickhouse-1</replica>#<replica>clickhouse-$n</replica>#" \
      -e "s#<server_id>1</server_id>#<server_id>$n</server_id>#" -e "s#clickhouse-1.$Z</interserver_http_host>#clickhouse-$n.$Z</interserver_http_host>#" \
      -e "/<s3>/,/<\/s3>/d" > "$work/ch$n.xml"
done
block /etc/clickhouse-keeper/keeper_config.xml "$work/rendered/witness-3.sh" | sed "s#/var/lib/clickhouse-keeper/#/var/lib/clickhouse/coordination/#g" > "$work/keeper.xml"
printf '<clickhouse><interserver_http_credentials><user>interserver</user><password>check</password></interserver_http_credentials></clickhouse>\n' > "$work/interserver.xml"

docker network create "$NET" >/dev/null
for n in 1 2; do
  docker run -d --name "majid-chrep-$n" --network "$NET" --network-alias "clickhouse-$n.$Z" -e CLICKHOUSE_SKIP_USER_SETUP=1 \
    $([ "$n" = 1 ] && echo "-p 127.0.0.1:18124:8123") \
    -v "$work/ch$n.xml:/etc/clickhouse-server/config.d/majid.xml" -v "$work/interserver.xml:/etc/clickhouse-server/config.d/interserver.xml" \
    -v "$work/clickhouse-$n:/etc/clickhouse-server/certs" "clickhouse/clickhouse-server:$VERSION" >/dev/null
done
docker run -d --name majid-chrep-k --network "$NET" --network-alias "witness-3.$Z" \
  -v "$work/keeper.xml:/etc/clickhouse-keeper/keeper_config.xml" -v "$work/witness-3:/etc/clickhouse-keeper/certs" "clickhouse/clickhouse-keeper:$VERSION" >/dev/null

q() { docker exec "majid-chrep-$1" clickhouse-client -q "$2"; }
for n in 1 2; do
  for _ in $(seq 1 60); do q "$n" "SELECT count() FROM system.zookeeper WHERE path = '/'" >/dev/null 2>&1 && break; sleep 2; done
  q "$n" "CREATE DATABASE IF NOT EXISTS majid ENGINE = Replicated('/clickhouse/databases/majid', '{shard}', '{replica}')"
done
echo "clickhouse replicas: Keeper has a quorum over TLS"

CLICKHOUSE_URL=http://localhost:18124 CLICKHOUSE_USER=default CLICKHOUSE_PASSWORD= CLICKHOUSE_REPLICATED=1 npm run -s analytics:migrate
engines=$(q 2 "SELECT engine FROM system.tables WHERE database = 'majid' AND engine LIKE '%MergeTree' FORMAT TSV")
echo "$engines" | grep -qv '^Replicated' && { echo "clickhouse replicas: unreplicated table on replica 2: $engines"; exit 1; }
echo "clickhouse replicas: migrations made replicated tables on both"

row() { echo "INSERT INTO majid.telemetry (ts, source, external_id, asset_type, lat, lon, h3_cell, event_id) VALUES (now64(3), 'check', '$1', 'vehicle', 47, 8, 0, '$1')"; }
count() { q "$1" "SELECT count() FROM majid.telemetry WHERE source = 'check'"; }
wait_count() {
  for _ in $(seq 1 30); do [ "$(count "$1")" = "$2" ] && return 0; sleep 1; done
  echo "clickhouse replicas: replica $1 has $(count "$1") rows, expected $2"
  exit 1
}
q 1 "$(row v1)" && wait_count 2 1
q 2 "$(row v2)" && wait_count 1 2
[ "$(q 2 "SELECT sum(fixes) FROM majid.telemetry_daily WHERE source = 'check'")" = 2 ] || { echo "clickhouse replicas: rollup not replicated"; exit 1; }
echo "clickhouse replicas: rows and rollups written on either replica reach the other"

docker stop majid-chrep-1 >/dev/null
q 2 "$(row v3)"
docker start majid-chrep-1 >/dev/null
for _ in $(seq 1 60); do count 1 >/dev/null 2>&1 && break; sleep 2; done
wait_count 1 3
echo "clickhouse replicas: replica 2 took a write with replica 1 down, and replica 1 caught up"
