#!/usr/bin/env bash
# Runs the ClickHouse replica pair's settings in containers, as databases.tf would
# deploy them: two ClickHouse servers with the rendered config (embedded Keeper,
# interserver HTTPS) and a standalone Keeper with its rendered config, all with
# certificates from a throwaway CA. Then it makes the Replicated database, runs the
# analytics migrations with replicated engines, and checks that rows written on
# either replica reach the other, also while one replica is down.
#   make terraform-clickhouse-check   (needs Docker and terraform)
#
# With SERVICES_IMAGE (the services image; make terraform-clickhouse-services-check),
# the analytics sink runs on top: a TCP load balancer that, like the AWS one, sends
# 8443 to the replicas that answer /ping over HTTPS (every 10 s, two failures out);
# a broker; and the ingest gateway and analytics sink, reaching ClickHouse as in AWS
# (https://clickhouse.<zone>:8443, checked against the CA). A van reports every
# 100 ms through the gateway while replica 1 is killed. Every fix the gateway
# accepted must be in ClickHouse on replica 2 at once and on replica 1 once it is
# back, with the sink never restarting.
set -euo pipefail
cd "$(dirname "$0")/../../../.."
VERSION=24.8
Z=majid-staging.internal
NET=majid-chrep
work=$(mktemp -d)
cleanup() {
  docker rm -f majid-chrep-1 majid-chrep-2 majid-chrep-k majid-chrep-lb majid-chrep-redpanda majid-chrep-gateway majid-chrep-sink >/dev/null 2>&1 || true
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
  port=()
  [ "$n" = 1 ] && port=(-p 127.0.0.1:18124:8123)
  docker run -d --name "majid-chrep-$n" --network "$NET" --network-alias "clickhouse-$n.$Z" -e CLICKHOUSE_SKIP_USER_SETUP=1 \
    "${port[@]}" \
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

CLICKHOUSE_URL=http://localhost:18124 CLICKHOUSE_USER=default CLICKHOUSE_PASSWORD="" CLICKHOUSE_REPLICATED=1 npm run -s analytics:migrate
engines=$(q 2 "SELECT engine FROM system.tables WHERE database = 'majid' AND engine LIKE '%MergeTree' FORMAT TSV")
grep -qv "^Replicated" <<<"$engines" && { echo "clickhouse replicas: unreplicated table on replica 2: $engines"; exit 1; }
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

[ -n "${SERVICES_IMAGE:-}" ] || exit 0
svc=$SERVICES_IMAGE
cat > "$work/haproxy.cfg" <<CFG
global
  log stdout format raw local0
resolvers docker
  nameserver dns 127.0.0.11:53
  hold valid 1s
defaults
  mode tcp
  log global
  timeout connect 3s
  timeout client 1h
  timeout server 1h
  default-server inter 10s fall 2 rise 2 resolvers docker init-addr libc,none
frontend clickhouse
  bind :8443
  default_backend replicas
backend replicas
  option httpchk GET /ping
  http-check expect status 200
  server clickhouse-1 clickhouse-1.$Z:8443 check check-ssl verify required ca-file /certs/ca.crt verifyhost clickhouse-1.$Z
  server clickhouse-2 clickhouse-2.$Z:8443 check check-ssl verify required ca-file /certs/ca.crt verifyhost clickhouse-2.$Z
CFG
chmod 644 "$work/haproxy.cfg"
docker run -d --name majid-chrep-lb --network "$NET" --network-alias "clickhouse.$Z" \
  -v "$work/haproxy.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro" -v "$work/ca.crt:/certs/ca.crt:ro" haproxy:3.0 >/dev/null
docker run -d --name majid-chrep-redpanda --network "$NET" redpandadata/redpanda:v24.2.7 redpanda start --mode=dev-container --smp=1 --memory=1G \
  --overprovisioned --kafka-addr=0.0.0.0:9092 --advertise-kafka-addr=majid-chrep-redpanda:9092 \
  --schema-registry-addr=0.0.0.0:8081 --set redpanda.auto_create_topics_enabled=false --set redpanda.write_caching_default=false >/dev/null
env_args=(-e "CLICKHOUSE_URL=https://clickhouse.$Z:8443" -e CLICKHOUSE_USER=default -e CLICKHOUSE_PASSWORD= -e CLICKHOUSE_REPLICATED=1
  -e NODE_EXTRA_CA_CERTS=/certs/ca.crt -e KAFKA_BROKERS=majid-chrep-redpanda:9092 -e SCHEMA_REGISTRY_URL=http://majid-chrep-redpanda:8081
  -e LOG_LEVEL=warn -v "$work/ca.crt:/certs/ca.crt:ro")
wait_for() {
  local what=$1 tries=$2; shift 2
  for _ in $(seq 1 "$tries"); do "$@" && return 0; sleep 2; done
  echo "clickhouse replicas: timed out waiting for $what"
  exit 1
}
for step in packages/kafka/src/cli/create-topics.ts packages/kafka/src/cli/register-schemas.ts; do
  s() { docker run --rm --network "$NET" "${env_args[@]}" "$svc" "$step" >/dev/null 2>&1; }
  wait_for "$step" 60 s
done
# Restarted when they exit, as Kubernetes restarts a crashed pod.
docker run -d --name majid-chrep-sink --network "$NET" --restart on-failure "${env_args[@]}" "$svc" services/analytics-sink/src/main.ts >/dev/null
docker run -d --name majid-chrep-gateway --network "$NET" --restart on-failure -p 127.0.0.1:18481:8080 "${env_args[@]}" \
  "$svc" services/ingest-gateway/src/main.ts >/dev/null
gw_ready() { curl -fsS -o /dev/null --noproxy 127.0.0.1 http://127.0.0.1:18481/readyz; }
wait_for "the gateway" 60 gw_ready
echo "clickhouse replicas: load balancer, broker, gateway and analytics sink up; CLICKHOUSE_URL is https://clickhouse.$Z:8443"

# A van reporting every 100 ms through the gateway: 15 s before the kill, and on
# through it. Each fix the gateway accepts (202) is noted.
base=$(date -u +%s)
accepted=$work/accepted
sent=0
: > "$accepted"
send() {
  local ts code
  ts=$(date -u -d "@$((base + $1))" +%Y-%m-%dT%H:%M:%SZ)
  code=$(curl -s -o /dev/null -w '%{http_code}' --noproxy 127.0.0.1 -m 5 -X POST http://127.0.0.1:18481/v1/telemetry \
    -H 'content-type: application/json' \
    -d "{\"source\":\"failover-check\",\"external_id\":\"van-ch\",\"asset_type\":\"vehicle\",\"ts\":\"$ts\",\"lat\":47.37,\"lon\":8.54}" || true)
  [ "$code" = 202 ] && echo "$ts" >> "$accepted"
  return 0
}
held() { q "$1" "SELECT count() FROM majid.telemetry FINAL WHERE source = 'failover-check'" 2>/dev/null; }
while [ $sent -lt 150 ]; do send $sent; sent=$((sent + 1)); sleep 0.1; done
before=$(wc -l < "$accepted")
caught_up() { [ "$(held 2)" = "$before" ]; }
wait_for "the sink to store the first $before fixes" 30 caught_up
echo "clickhouse replicas: $before fixes accepted and in ClickHouse through the load balancer"

docker kill majid-chrep-1 >/dev/null
killed=$(date +%s)
# Keep sending until 30 s after the load balancer took replica 1 out.
moved=""
while :; do
  send $sent; sent=$((sent + 1)); sleep 0.1
  if [ -z "$moved" ] && grep -Eq "clickhouse-1 is (going )?DOWN" <<<"$(docker logs majid-chrep-lb 2>&1)"; then
    moved=$(date +%s)
    echo "clickhouse replicas: replica 1 killed; the load balancer took it out after $((moved - killed)) s"
  fi
  [ -n "$moved" ] && [ $(($(date +%s) - moved)) -ge 30 ] && break
  [ $(($(date +%s) - killed)) -ge 120 ] && { echo "clickhouse replicas: the load balancer never took replica 1 out"; docker logs --tail 20 majid-chrep-lb; exit 1; }
done
total=$(wc -l < "$accepted")
all_on() { [ "$(held "$1")" = "$total" ]; }
if ! (for _ in $(seq 1 45); do all_on 2 && exit 0; sleep 2; done; exit 1); then
  echo "clickhouse replicas: $(held 2) of $total accepted fixes on replica 2"
  docker logs --tail 30 majid-chrep-sink 2>&1
  exit 1
fi
echo "clickhouse replicas: all $total fixes the gateway accepted are on replica 2 ($((sent - total)) of $sent refused)"
# A service starting now runs the migrations: they must not wait for replica 1.
started=$(date +%s)
timeout 60 docker run --rm --network "$NET" "${env_args[@]}" "$svc" packages/analytics/src/cli/migrate.ts >/dev/null 2>&1 ||
  { echo "clickhouse replicas: the migrations did not finish with replica 1 down"; exit 1; }
echo "clickhouse replicas: the migrations ran with replica 1 down in $(($(date +%s) - started)) s"
docker start majid-chrep-1 >/dev/null
if ! (for _ in $(seq 1 60); do all_on 1 && exit 0; sleep 2; done; exit 1); then
  echo "clickhouse replicas: replica 1 has $(held 1) of $total fixes after coming back"
  exit 1
fi
# The sink rides the failover out without crashing (a restart would hide a sink
# that stops working until something restarts it).
restarts=$(docker inspect -f '{{.RestartCount}}' majid-chrep-sink)
[ "$restarts" = 0 ] || { echo "clickhouse replicas: the analytics sink restarted $restarts times during the failover"; docker logs --tail 30 majid-chrep-sink 2>&1; exit 1; }
echo "clickhouse replicas: replica 1 came back with all $total fixes; the analytics sink never restarted"
