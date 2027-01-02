#!/usr/bin/env bash
# Development PKI for the mTLS gateway (plan 10). Not for production.
#
#   scripts/dev-pki.sh init [dir]              device CA + gateway certificate for localhost
#   scripts/dev-pki.sh device <id> [dir]       a device certificate (CN = <id>) signed by the CA,
#                                              and an Ed25519 signing key for its fixes (plan 11)
#   scripts/dev-pki.sh server <name> [dir]     another server certificate for localhost, signed by
#                                              the CA, as <name>.{key,crt} (a gateway certificate
#                                              to rotate to)
#
# Files go to .tmp/pki by default: device-ca.{key,crt}, gateway.{key,crt},
# devices/<id>.{key,crt}, and devices/<id>.ed25519 (PKCS #8, base64) with
# devices/<id>.ed25519.pub (raw public key, base64). Register the device with
# `npm run devices -- add <id> --public-key "$(cat .tmp/pki/devices/<id>.ed25519.pub)"`.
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
    # The same certificate serves EMQX's mTLS listener; its container runs as
    # another user, so the dev key must be readable. Never do this outside dev.
    chmod 0644 "$dir/gateway.key"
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
    openssl genpkey -algorithm ed25519 -out "$dir/devices/$id.ed25519.pem" 2>/dev/null
    openssl pkey -in "$dir/devices/$id.ed25519.pem" -outform DER | base64 -w0 > "$dir/devices/$id.ed25519"
    openssl pkey -in "$dir/devices/$id.ed25519.pem" -pubout -outform DER | tail -c 32 | base64 -w0 > "$dir/devices/$id.ed25519.pub"
    rm -f "$dir/devices/$id.ed25519.pem"
    echo "device certificate $dir/devices/$id.crt (fingerprint: $(openssl x509 -in "$dir/devices/$id.crt" -noout -fingerprint -sha256 | cut -d= -f2))"
    echo "signing key $dir/devices/$id.ed25519 (public key: $(cat "$dir/devices/$id.ed25519.pub"))"
    ;;
  server)
    name="${2:?file name, e.g. gateway-next}"
    dir="${3:-.tmp/pki}"
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
      -keyout "$dir/$name.key" -out "$dir/$name.csr" -subj "/CN=localhost" 2>/dev/null
    printf "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n" > "$dir/$name.ext"
    openssl x509 -req -in "$dir/$name.csr" -CA "$dir/device-ca.crt" -CAkey "$dir/device-ca.key" -CAcreateserial \
      -days 365 -out "$dir/$name.crt" -extfile "$dir/$name.ext" 2>/dev/null
    rm -f "$dir/$name.csr" "$dir/$name.ext"
    echo "server certificate $dir/$name.crt (fingerprint: $(openssl x509 -in "$dir/$name.crt" -noout -fingerprint -sha256 | cut -d= -f2))"
    ;;
  *)
    echo "usage: $0 init [dir] | device <id> [dir] | server <name> [dir]" >&2
    exit 2
    ;;
esac
