#!/usr/bin/env bash
# Runs the TimescaleDB failover settings in containers, as databases.tf would deploy
# them: three etcd members with the rendered etcd settings, and two TimescaleDB
# nodes running Patroni with the rendered Patroni settings, all with certificates
# from a throwaway CA. Then it writes to the primary, kills it, and checks that
# Patroni promotes the standby by itself, that nothing acknowledged is lost, that
# the new primary takes writes, and that the old primary rejoins as a standby.
#   make terraform-timescale-check   (needs Docker and terraform)
set -euo pipefail
cd "$(dirname "$0")/../../../.."
Z=majid-staging.internal
NET=majid-tsfail
IMAGE=timescale/timescaledb-ha:pg16
ETCD=gcr.io/etcd-development/etcd:v3.5.17
work=$(mktemp -d)
names=(timescale-1 timescale-2 witness-3)
cleanup() {
  docker rm -f majid-tsfail-timescale-1 majid-tsfail-timescale-2 majid-tsfail-etcd-timescale-1 majid-tsfail-etcd-timescale-2 majid-tsfail-etcd-witness-3 >/dev/null 2>&1 || true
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

# The old primary comes back and follows the new one (pg_rewind if it had diverged).
docker start "majid-tsfail-$first" >/dev/null
rejoined() { api "$first" replica && [ "$(psql_on "$first" -c "SELECT count(*) FROM fixes" 2>/dev/null)" = 51 ]; }
wait_for "$first to rejoin as a standby" 90 rejoined
echo "timescale failover: $first rejoined as a standby with every row"
