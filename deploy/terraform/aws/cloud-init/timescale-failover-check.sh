#!/usr/bin/env bash
# Runs the TimescaleDB failover settings in containers, as databases.tf would deploy
# them: three etcd members with the rendered etcd settings, and two TimescaleDB
# nodes running Patroni with the rendered Patroni settings, all with certificates
# from a throwaway CA. Then it writes to the primary, kills it, and checks that
# Patroni promotes the standby by itself, that nothing acknowledged is lost, that
# the new primary takes writes, and that the old primary rejoins as a standby.
#   make terraform-timescale-check   (needs Docker and terraform)
#
# With SERVICES_IMAGE (the services image; make terraform-timescale-services-check),
# the platform runs on top instead: a TCP load balancer that, like the AWS one,
# sends 5432 to whichever node Patroni's REST API calls the primary and cuts
# connections to a node that stops being it; a broker; the migrations; and the
# ingest gateway, telemetry writer, alert engine and analytics sink (with a
# ClickHouse), connecting as DATABASE_URL does in AWS (timescale.<zone>,
# sslmode=verify-full). A van goes in and out of a geofence every 2 s, reporting
# through the gateway every 100 ms while the primary is killed. Every fix the
# gateway accepted must be in the database afterwards (on both nodes once the old
# primary is back) and in ClickHouse, and every crossing among them must have
# raised its alert exactly once, with no service restarting.
set -euo pipefail
cd "$(dirname "$0")/../../../.."
Z=majid-staging.internal
NET=majid-tsfail
IMAGE=timescale/timescaledb-ha:pg16
ETCD=gcr.io/etcd-development/etcd:v3.5.17
HAPROXY=haproxy:3.0
REDPANDA=redpandadata/redpanda:v24.2.7
CLICKHOUSE=clickhouse/clickhouse-server:24.8
work=$(mktemp -d)
names=(timescale-1 timescale-2 witness-3)
cleanup() {
  docker rm -f majid-tsfail-timescale-1 majid-tsfail-timescale-2 majid-tsfail-etcd-timescale-1 majid-tsfail-etcd-timescale-2 majid-tsfail-etcd-witness-3 \
    majid-tsfail-lb majid-tsfail-redpanda majid-tsfail-gateway majid-tsfail-writer \
    majid-tsfail-clickhouse majid-tsfail-alerts majid-tsfail-analytics >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  # The node directories belong to the containers' postgres user (1000).
  sudo chown -R "$(id -u)" "$work"
  rm -rf "$work"
}
[ -n "${KEEP_CONTAINERS:-}" ] || trap cleanup EXIT

CLOUD_INIT_OUT="$work/rendered" deploy/terraform/aws/cloud-init/check.sh >/dev/null
# One heredoc of a rendered script, by its opening line.
block() { awk -v start="$1" '$0 == start { on = 1; next } on && $0 == "'"$2"'" { exit } on' "$3"; }

# A throwaway CA and a certificate for each node, as Terraform makes them (the
# TimescaleDB nodes also answer for the load balancer's name).
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$work/ca.key" -out "$work/ca.crt" -days 2 -subj "/CN=check CA" 2>/dev/null
for n in "${names[@]}"; do
  mkdir -p "$work/$n"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$work/$n/server.key" -out "$work/$n.csr" -subj "/CN=$n.$Z" 2>/dev/null
  printf 'subjectAltName=DNS:%s.%s,DNS:timescale.%s\nextendedKeyUsage=serverAuth,clientAuth\n' "$n" "$Z" "$Z" > "$work/$n.ext"
  openssl x509 -req -in "$work/$n.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial -out "$work/$n/server.crt" -days 2 -extfile "$work/$n.ext" 2>/dev/null
  cp "$work/ca.crt" "$work/$n/ca.crt"
  chmod 644 "$work/$n"/*
done

docker network create "$NET" >/dev/null
# Patroni: the rendered settings with the image's paths and passwords filled in.
for n in timescale-1 timescale-2; do
  block "cat > /etc/patroni/config.yml <<PATRONI" PATRONI "$work/rendered/$n.sh" |
    sed -e "s#\$NAME#$n#; s#\$HOST#$n.$Z#g; s#\$DATA#/home/postgres/majid/data#; s#\$PG#16#; s#\$VPC_CIDR#0.0.0.0/0#g" \
      -e "s#\$postgres_password#check-postgres#; s#\$replication_password#check-replication#" \
      -e "s#/etc/postgresql/majid/#/certs/#g" -e "s#^  pgpass: .*#  pgpass: /tmp/pgpass#" > "$work/$n.yml"
  grep -q '\$' "$work/$n.yml" && { echo "timescale failover: unfilled value in $n's Patroni settings"; grep -n '\$' "$work/$n.yml"; exit 1; }
done
sudo chown -R 1000:1000 "$work/timescale-1" "$work/timescale-2" "$work/timescale-1.yml" "$work/timescale-2.yml"
sudo chmod 600 "$work/timescale-1/server.key" "$work/timescale-2/server.key"
for n in timescale-1 timescale-2; do
  docker run -d --name "majid-tsfail-$n" --network "$NET" --network-alias "$n.$Z" ${PATRONI_LOG_LEVEL:+-e PATRONI_LOG_LEVEL=$PATRONI_LOG_LEVEL} \
    -v "$work/$n:/certs:ro" -v "$work/$n.yml:/etc/patroni.yml:ro" --entrypoint patroni "$IMAGE" /etc/patroni.yml >/dev/null
done
# etcd: the rendered environment file, as the etcd binary reads it. On the TimescaleDB
# nodes it shares the node's network, as it shares the machine in AWS.
for n in "${names[@]}"; do
  block "  cat > /etc/default/etcd <<'ETCD'" ETCD "$work/rendered/$n.sh" | sed -e 's#/etc/etcd/certs/#/certs/#' -e 's#/var/lib/etcd/majid#/tmp/etcd#' > "$work/$n.etcd.env"
  if [ "$n" = witness-3 ]; then net=(--network "$NET" --network-alias "$n.$Z"); else net=(--network "container:majid-tsfail-$n"); fi
  docker run -d --name "majid-tsfail-etcd-$n" "${net[@]}" --env-file "$work/$n.etcd.env" -v "$work/$n:/certs:ro" "$ETCD" /usr/local/bin/etcd >/dev/null
done

api() { docker exec "majid-tsfail-$1" curl -fsS --cacert /certs/ca.crt "https://$1.$Z:8008/$2" >/dev/null 2>&1; }
psql_on() { docker exec -i "majid-tsfail-$1" psql -h /var/run/postgresql -U postgres -v ON_ERROR_STOP=1 -tA "${@:2}"; }
primary() { for n in timescale-1 timescale-2; do api "$n" primary && { echo "$n"; return 0; }; done; return 1; }
wait_for() {
  local what=$1 tries=$2; shift 2
  for _ in $(seq 1 "$tries"); do "$@" && return 0; sleep 2; done
  echo "timescale failover: timed out waiting for $what"
  for n in timescale-1 timescale-2; do echo "--- $n"; docker logs "majid-tsfail-$n" 2>&1 | grep -v '^  File\|^    \|^Traceback' | tail -25; done
  exit 1
}
has_primary() { primary >/dev/null; }
has_standby() { api "$1" replica; }

wait_for "a primary" 90 has_primary
first=$(primary)
other=$([ "$first" = timescale-1 ] && echo timescale-2 || echo timescale-1)
wait_for "$other as a streaming standby" 90 has_standby "$other"
echo "timescale failover: $first is primary, $other streams from it (etcd and Patroni over TLS)"

# Synchronous mode: once Patroni names the standby synchronous, each commit returns
# only after the standby has it. PostgreSQL reports it sync a moment before Patroni
# records it in etcd, and Patroni promotes only the standby etcd names, so wait
# for both (Patroni's /sync answers 200 on that standby).
is_sync() { [ "$(psql_on "$first" -c "SELECT sync_state FROM pg_stat_replication" 2>/dev/null)" = sync ] && api "$other" sync; }
wait_for "$other to be the synchronous standby" 60 is_sync
services_scenario() {
  local svc=$SERVICES_IMAGE url lb_cfg
  # The role, database and extensions, as the node's cloud-init makes them on the primary.
  psql_on "$first" -c "CREATE ROLE majid LOGIN PASSWORD 'check-majid'" -c "CREATE DATABASE majid OWNER majid" >/dev/null
  psql_on "$first" -d majid -c "CREATE EXTENSION IF NOT EXISTS timescaledb" -c "CREATE EXTENSION IF NOT EXISTS postgis" >/dev/null
  # The load balancer: a stand-in for the AWS one, with its health check (HTTPS to
  # Patroni's /primary every 10 s, two failures down, two passes up) and its
  # connection termination on a node that goes unhealthy.
  lb_cfg=$work/haproxy.cfg
  cat > "$lb_cfg" <<CFG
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
  default-server inter 10s fall 2 rise 2 on-marked-down shutdown-sessions resolvers docker init-addr libc,none
frontend primary
  bind :5432
  default_backend primary
backend primary
  option httpchk GET /primary
  http-check expect status 200
  server timescale-1 timescale-1.$Z:5432 check port 8008 check-ssl verify required ca-file /certs/ca.crt verifyhost timescale-1.$Z
  server timescale-2 timescale-2.$Z:5432 check port 8008 check-ssl verify required ca-file /certs/ca.crt verifyhost timescale-2.$Z
CFG
  docker run -d --name majid-tsfail-lb --network "$NET" --network-alias "timescale.$Z" \
    -v "$lb_cfg:/usr/local/etc/haproxy/haproxy.cfg:ro" -v "$work/ca.crt:/certs/ca.crt:ro" "$HAPROXY" >/dev/null
  docker run -d --name majid-tsfail-redpanda --network "$NET" "$REDPANDA" redpanda start --mode=dev-container --smp=1 --memory=1G \
    --overprovisioned --kafka-addr=0.0.0.0:9092 --advertise-kafka-addr=majid-tsfail-redpanda:9092 \
    --schema-registry-addr=0.0.0.0:8081 --set redpanda.auto_create_topics_enabled=false --set redpanda.write_caching_default=false >/dev/null
  docker run -d --name majid-tsfail-clickhouse --network "$NET" -e CLICKHOUSE_DB=majid -e CLICKHOUSE_USER=majid -e CLICKHOUSE_PASSWORD=majid \
    -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 "$CLICKHOUSE" >/dev/null
  url="postgres://majid:check-majid@timescale.$Z:5432/majid?sslmode=verify-full"
  env_args=(-e "DATABASE_URL=$url" -e NODE_EXTRA_CA_CERTS=/certs/ca.crt -e KAFKA_BROKERS=majid-tsfail-redpanda:9092
    -e SCHEMA_REGISTRY_URL=http://majid-tsfail-redpanda:8081 -e CLICKHOUSE_URL=http://majid-tsfail-clickhouse:8123 -e LOG_LEVEL=warn
    -v "$work/ca.crt:/certs/ca.crt:ro")
  through_lb() { docker run --rm --network "$NET" "${env_args[@]}" "$svc" "$@" >/dev/null 2>&1; }
  ready() { through_lb packages/db/src/cli/migrate.ts; }
  wait_for "the load balancer to reach the primary and the migrations to run" 60 ready
  for step in packages/kafka/src/cli/create-topics.ts packages/kafka/src/cli/register-schemas.ts; do
    s() { through_lb "$step"; }
    wait_for "$step" 60 s
  done
  # A geofence the van drives in and out of, made as the query API makes one (with
  # its H3 covering).
  # shellcheck disable=SC2016 # TypeScript, not shell
  geofence() {
    docker run --rm --network "$NET" "${env_args[@]}" -w /app/packages/geofences "$svc" --input-type=module -e '
      import { createPool } from "@majid/db";
      import { PgGeofenceStore } from "@majid/geofences";
      const pool = createPool();
      await new PgGeofenceStore(pool).create({ name: "Failover depot", polygon: { type: "Polygon",
        coordinates: [[[8.53, 47.36], [8.55, 47.36], [8.55, 47.38], [8.53, 47.38], [8.53, 47.36]]] } });
      await pool.end();' >/dev/null 2>&1
  }
  wait_for "the geofence" 60 geofence
  ch_ready() { docker exec majid-tsfail-clickhouse clickhouse-client -q "SELECT 1" >/dev/null 2>&1; }
  wait_for "ClickHouse" 60 ch_ready
  # Restarted when they exit, as Kubernetes restarts a crashed pod.
  services=(writer gateway alerts analytics)
  docker run -d --name majid-tsfail-writer --network "$NET" --restart on-failure "${env_args[@]}" "$svc" services/telemetry-writer/src/main.ts >/dev/null
  docker run -d --name majid-tsfail-gateway --network "$NET" --restart on-failure -p 127.0.0.1:18480:8080 "${env_args[@]}" \
    "$svc" services/ingest-gateway/src/main.ts >/dev/null
  docker run -d --name majid-tsfail-alerts --network "$NET" --restart on-failure -e ALERT_GEOFENCE_RELOAD_MS=1000 "${env_args[@]}" \
    "$svc" services/alert-engine/src/main.ts >/dev/null
  docker run -d --name majid-tsfail-analytics --network "$NET" --restart on-failure "${env_args[@]}" "$svc" services/analytics-sink/src/main.ts >/dev/null
  gw_ready() { curl -fsS -o /dev/null --noproxy 127.0.0.1 http://127.0.0.1:18480/readyz; }
  wait_for "the gateway" 60 gw_ready
  echo "timescale failover: load balancer, broker, ClickHouse, gateway, writer, alert engine and analytics sink up; DATABASE_URL is timescale.$Z with sslmode=verify-full"

  # A van reporting every 100 ms through the gateway: 15 s before the kill, and on
  # through the failover, inside the geofence for 20 fixes (2 s), then outside for
  # 20, and so on. Each fix the gateway accepts (202) is noted, with where it was.
  local base accepted=$work/accepted sent=0
  base=$(date -u +%s)
  : > "$accepted"
  send() {
    local n=$1 ts code where lon
    ts=$(date -u -d "@$((base + n))" +%Y-%m-%dT%H:%M:%SZ)
    if [ $(((n / 20) % 2)) = 0 ]; then where=in lon=8.54; else where=out lon=8.60; fi
    code=$(curl -s -o /dev/null -w '%{http_code}' --noproxy 127.0.0.1 -m 5 -X POST http://127.0.0.1:18480/v1/telemetry \
      -H 'content-type: application/json' \
      -d "{\"source\":\"failover-check\",\"external_id\":\"van-fo\",\"asset_type\":\"vehicle\",\"ts\":\"$ts\",\"lat\":47.37,\"lon\":$lon}" || true)
    [ "$code" = 202 ] && echo "$ts $where" >> "$accepted"
    return 0
  }
  while [ $sent -lt 150 ]; do send $sent; sent=$((sent + 1)); sleep 0.1; done
  stored() { psql_on "$1" -d majid -c "SELECT count(*) FROM telemetry t JOIN assets a ON a.id = t.asset_id WHERE a.source = 'failover-check'" 2>/dev/null; }
  local before
  before=$(wc -l < "$accepted")
  caught_up() { [ "$(stored "$first")" = "$before" ]; }
  wait_for "the writer to store the first $before fixes" 30 caught_up
  echo "timescale failover: $before fixes accepted and stored through the load balancer on $first"

  docker kill "majid-tsfail-$first" >/dev/null
  killed=$(date +%s)
  # What a client of the load balancer sees, as DATABASE_URL does.
  via_lb() {
    docker run --rm --network "$NET" -e PGPASSWORD=check-majid -v "$work/ca.crt:/ca.crt:ro" --entrypoint psql "$IMAGE" \
      "host=timescale.$Z dbname=majid user=majid sslmode=verify-full sslrootcert=/ca.crt connect_timeout=2" -tAc "$1" 2>/dev/null || true
  }
  # Keep sending through the failover, until 30 s after the load balancer moved.
  local moved=""
  while :; do
    send $sent; sent=$((sent + 1)); sleep 0.1
    if [ -z "$moved" ] && api "$other" primary && [ "$(via_lb "SELECT pg_is_in_recovery()")" = f ]; then
      moved=$(date +%s)
      echo "timescale failover: $first killed; Patroni promoted $other and the load balancer sent 5432 to it after $((moved - killed)) s"
    fi
    [ -n "$moved" ] && [ $(($(date +%s) - moved)) -ge 30 ] && break
    [ $(($(date +%s) - killed)) -ge 150 ] && { echo "timescale failover: the load balancer never reached a new primary"; docker logs --tail 20 majid-tsfail-lb; exit 1; }
  done
  local total
  total=$(wc -l < "$accepted")
  all_stored() { [ "$(stored "$other")" = "$total" ]; }
  if ! (for _ in $(seq 1 45); do all_stored && exit 0; sleep 2; done; exit 1); then
    echo "timescale failover: $(stored "$other") of $total accepted fixes stored on $other"
    docker logs --tail 30 majid-tsfail-writer 2>&1
    exit 1
  fi
  # Every crossing among the accepted fixes, in order (the first fix only sets the
  # van's state), raises one alert: an enter or an exit at that fix's time.
  local crossings alerts_held
  crossings=$(awk 'NR > 1 && $2 != prev { n++ } { prev = $2 } END { print n + 0 }' "$accepted")
  alerts_db() {
    psql_on "$other" -d majid -c "SELECT count(*) || ' ' || count(DISTINCT (kind, event_ts)) FROM alerts WHERE asset_key = 'failover-check:van-fo'" 2>/dev/null
  }
  all_alerts() { [ "$(alerts_db)" = "$crossings $crossings" ]; }
  if ! (for _ in $(seq 1 45); do all_alerts && exit 0; sleep 2; done; exit 1); then
    echo "timescale failover: alerts (all, distinct) $(alerts_db) for $crossings crossings"
    docker logs --tail 30 majid-tsfail-alerts 2>&1
    exit 1
  fi
  alerts_held=$crossings
  # ClickHouse took every fix, though only TimescaleDB failed over.
  in_clickhouse() {
    docker exec majid-tsfail-clickhouse clickhouse-client -q "SELECT count() FROM majid.telemetry FINAL WHERE source = 'failover-check'" 2>/dev/null
  }
  all_in_clickhouse() { [ "$(in_clickhouse)" = "$total" ]; }
  if ! (for _ in $(seq 1 30); do all_in_clickhouse && exit 0; sleep 2; done; exit 1); then
    echo "timescale failover: $(in_clickhouse) of $total accepted fixes in ClickHouse"
    docker logs --tail 30 majid-tsfail-analytics 2>&1
    exit 1
  fi
  local restarts=0 refused name n
  # The services ride the failover out without crashing (a restart would hide a
  # service that stops working until something restarts it).
  for name in "${services[@]}"; do
    n=$(docker inspect -f '{{.RestartCount}}' "majid-tsfail-$name")
    if [ "$n" != 0 ]; then
      echo "timescale failover: the $name service restarted $n times during the failover"
      docker logs --tail 30 "majid-tsfail-$name" 2>&1
      restarts=$((restarts + n))
    fi
  done
  [ "$restarts" = 0 ] || exit 1
  refused=$((sent - total))
  echo "timescale failover: all $total fixes the gateway accepted are stored on $other and in ClickHouse, and their $alerts_held geofence crossings raised one alert each ($refused of $sent refused; no service restarted)"
  total_fixes=$total
}

plain_scenario() {
  psql_on "$first" -c "CREATE EXTENSION IF NOT EXISTS timescaledb" -c "CREATE TABLE fixes (ts timestamptz NOT NULL, n int)" \
    -c "SELECT create_hypertable('fixes', 'ts')" >/dev/null
  for i in $(seq 1 50); do echo "INSERT INTO fixes VALUES (now(), $i);"; done | psql_on "$first" >/dev/null
  echo "timescale failover: $other is the synchronous standby; 50 rows committed on $first"

  # The primary goes away at once.
  docker kill "majid-tsfail-$first" >/dev/null
  killed=$(date +%s)
  promoted() { api "$other" primary; }
  wait_for "$other to be promoted" 60 promoted
  echo "timescale failover: $first killed; Patroni promoted $other after $(($(date +%s) - killed)) s"
  # Patroni reaches its own node only over the Unix socket: a TLS attempt to localhost
  # fails the certificate's name check and, for the replication connection, stops
  # the standby from proving it is the healthiest node, so it is never promoted.
  if grep -q 'does not match host name "localhost"' <<<"$(docker logs "majid-tsfail-$other" 2>&1)"; then
    echo "timescale failover: Patroni on $other tried TLS to localhost"; exit 1
  fi
  rows=$(psql_on "$other" -c "SELECT count(*) FROM fixes")
  [ "$rows" = 50 ] || { echo "timescale failover: $rows of 50 acknowledged rows on the new primary"; exit 1; }
  psql_on "$other" -c "INSERT INTO fixes VALUES (now(), 51)" >/dev/null
  echo "timescale failover: all 50 acknowledged rows are on $other, which takes writes"
}

if [ -n "${SERVICES_IMAGE:-}" ]; then services_scenario; else plain_scenario; fi

# The old primary comes back and follows the new one (pg_rewind if it had diverged).
docker start "majid-tsfail-$first" >/dev/null
if [ -n "${SERVICES_IMAGE:-}" ]; then
  rejoined() { api "$first" replica && [ "$(stored "$first")" = "$total_fixes" ]; }
else
  rejoined() { api "$first" replica && [ "$(psql_on "$first" -c "SELECT count(*) FROM fixes" 2>/dev/null)" = 51 ]; }
fi
wait_for "$first to rejoin as a standby" 90 rejoined
echo "timescale failover: $first rejoined as a standby with every row"
