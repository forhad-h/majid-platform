#!/bin/sh
# Liveness check for one region's MirrorMaker 2 (plans 16 and 17): fails when the
# copies of every other region's MirrorMaker 2 heartbeats (<region>.heartbeats in
# this region's Kafka) have stopped growing since the last check. One region down
# stalls only its own copy; every copy stalled means this MirrorMaker 2 is stuck,
# which the chaos suite saw after this region's broker froze and came back.
#
#   mirror-live.sh <region> [mm2.properties] [state dir]
#
# Uses the Kafka CLI shipped in the MirrorMaker 2 image; reads this region's
# bootstrap servers (and security.protocol, if set) from the properties file.
set -u
region=$1
props=${2:-/etc/mm2/mm2.properties}
state=${3:-/tmp/mirror-live}
mkdir -p "$state"
value() { sed -n "s/^$1[[:space:]]*=[[:space:]]*//p" "$props" | head -n1; }
bootstrap=$(value "$region\\.bootstrap\\.servers")
[ -n "$bootstrap" ] || { echo "no $region.bootstrap.servers in $props"; exit 1; }
config=""
protocol=$(value "$region\\.security\\.protocol")
if [ -n "$protocol" ]; then
  config="$state/client.properties"
  echo "security.protocol=$protocol" >"$config"
fi
others=$(value clusters | tr ',' ' ')
checked=0
moving=0
for src in $others; do
  [ "$src" = "$region" ] && continue
  checked=$((checked + 1))
  end=$(/opt/kafka/bin/kafka-get-offsets.sh --bootstrap-server "$bootstrap" ${config:+--command-config "$config"} \
    --topic "$src.heartbeats" --time -1 2>/dev/null | awk -F: '{ s += $3 } END { print s + 0 }')
  before=$(cat "$state/$src" 2>/dev/null || echo -1)
  echo "$end" >"$state/$src"
  # First look, or growing since the last one: this copy is flowing.
  if [ "$before" = -1 ] || [ "$end" -gt "$before" ]; then moving=$((moving + 1)); fi
done
if [ "$checked" -gt 0 ] && [ "$moving" -eq 0 ]; then
  echo "no copy into $region has moved since the last check"
  exit 1
fi
echo "ok: $moving of $checked copies into $region moving"
