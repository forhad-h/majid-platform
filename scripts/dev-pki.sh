#!/usr/bin/env bash
# Development PKI for the mTLS gateway (plan 10). Not for production.
#
#   scripts/dev-pki.sh init [dir]              device CA + gateway certificate for localhost
#   scripts/dev-pki.sh device <id> [dir]       a device certificate (CN = <id>) signed by the CA
#
# Files go to .tmp/pki by default: device-ca.{key,crt}, gateway.{key,crt},
# devices/<id>.{key,crt}. Register the device with `npm run devices -- add <id>`.
set -euo pipefail

cmd="${1:-}"
case "$cmd" in
  init)
    dir="${2:-.tmp/pki}"
    mkdir -p "$dir/devices"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 365 \
      -keyout "$dir/device-ca.key" -out "$dir/device-ca.crt" -subj "/CN=Ibn Majid dev device CA" 2>/dev/null
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
      -keyout "$dir/gateway.key" -out "$dir/gateway.csr" -subj "/CN=localhost" 2>/dev/null
    printf "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n" > "$dir/gateway.ext"
    openssl x509 -req -in "$dir/gateway.csr" -CA "$dir/device-ca.crt" -CAkey "$dir/device-ca.key" -CAcreateserial \
      -days 365 -out "$dir/gateway.crt" -extfile "$dir/gateway.ext" 2>/dev/null
    rm -f "$dir/gateway.csr" "$dir/gateway.ext"
    echo "device CA and gateway certificate in $dir"
    ;;
  device)
    id="${2:?device id}"
    dir="${3:-.tmp/pki}"
    mkdir -p "$dir/devices"
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
      -keyout "$dir/devices/$id.key" -out "$dir/devices/$id.csr" -subj "/CN=$id" 2>/dev/null
    printf "extendedKeyUsage=clientAuth\n" > "$dir/devices/$id.ext"
    openssl x509 -req -in "$dir/devices/$id.csr" -CA "$dir/device-ca.crt" -CAkey "$dir/device-ca.key" -CAcreateserial \
      -days 365 -out "$dir/devices/$id.crt" -extfile "$dir/devices/$id.ext" 2>/dev/null
    rm -f "$dir/devices/$id.csr" "$dir/devices/$id.ext"
    echo "device certificate $dir/devices/$id.crt (fingerprint: $(openssl x509 -in "$dir/devices/$id.crt" -noout -fingerprint -sha256 | cut -d= -f2))"
    ;;
  *)
    echo "usage: $0 init [dir] | device <id> [dir]" >&2
    exit 2
    ;;
esac
