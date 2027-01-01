#!/usr/bin/env bash
# The production schema registry (deploy/helm/schema-registry, ADR 0016 update of
# 2027-01-02) on the kind cluster from scripts/kind-demo.sh, in the data namespace
# as deploy/terraform/aws installs it. Checks:
#   - three Redpanda nodes form one cluster, the registry's topic has three copies
#     and writes are acknowledged only once on disk (not developer mode);
#   - the platform's registry calls work against it (scripts/registry-check.ts):
#     ids from this region's block, imports with another region's ids, copied
#     versions, diverged histories settling;
#   - with one node gone, every schema is still there and a new one registers;
#   - a pod of the majid namespace reaches the registry, one of another doesn't.
#
#   scripts/kind-demo.sh && scripts/registry-kind.sh
#
# Needs docker, kind, helm, kubectl and node (npm ci). Uninstalls the registry at the end.
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER=${KIND_CLUSTER:-majid}
NS=data
TAG=${IMAGE_TAG:-dev}
WORK=.tmp/registry-kind
mkdir -p "$WORK"

fail() {
  echo "registry kind: FAIL: $*" >&2
  kubectl -n "$NS" get pods,pvc -o wide >&2 || true
  kubectl -n "$NS" describe pod schema-registry-0 2>/dev/null | tail -15 >&2 || true
  kubectl describe nodes 2>/dev/null | grep -A8 'Allocated resources' >&2 || true
  kubectl -n "$NS" logs -l app.kubernetes.io/name=schema-registry --tail=30 --prefix >&2 || true
  exit 1
}
ok() { echo "registry kind: ok: $*"; }
kubectl config use-context "kind-$CLUSTER" >/dev/null

kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl create namespace majid --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kind_range=$(docker network inspect kind -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' | tr ' ' '\n' | grep -E '^[0-9]+\.' | head -1)
[[ -n "$kind_range" ]] || fail "the kind docker network has no IPv4 range"
# Small requests (production asks 500m and 1.5 GiB each), to fit beside the
# release, Vault and Chaos Mesh on one kind node; Redpanda still gets its 1 GiB.
helm upgrade --install schema-registry deploy/helm/schema-registry -n "$NS" \
  --set resources.requests.cpu=10m --set resources.requests.memory=256Mi --set resources.limits.memory=1536Mi \
  --set storage.size=1Gi --set-json "networkPolicy.from=[{\"ipBlock\":{\"cidr\":\"$kind_range\"}}]" \
  --wait --timeout 10m || fail "the registry did not become ready"
ok "three nodes ready in the $NS namespace"

rpk() { kubectl -n "$NS" exec schema-registry-0 -c redpanda -- rpk "$@"; }
brokers=$(rpk cluster info 2>/dev/null | grep -c 'schema-registry-peers' || true)
[[ "$brokers" -ge 3 ]] || fail "the cluster lists $brokers nodes, not 3"
replicas=$(rpk topic list 2>/dev/null | awk '$1 == "_schemas" { print $3 }')
[[ "$replicas" == "3" ]] || fail "_schemas has ${replicas:-no} copies, not 3"
[[ "$(rpk cluster config get write_caching_default 2>/dev/null)" == *false* ]] || fail "write caching is on (acknowledged before disk)"
dev=$(kubectl -n "$NS" exec schema-registry-0 -c redpanda -- sh -c "grep -c 'developer_mode: true' /etc/redpanda/redpanda.yaml || true")
[[ "$dev" == "0" ]] || fail "the nodes run in developer mode"
ok "one cluster of 3 nodes, _schemas with 3 copies, acknowledged only once on disk"

# The check runs on this host and reaches the registry the way another region
# would, from outside the cluster: a NodePort to the registry pods, opened to the
# kind network's range (the host's address on it) like a peer region's range.
node_ip=$(docker inspect "$CLUSTER-control-plane" -f '{{with index .NetworkSettings.Networks "kind"}}{{.IPAddress}}{{end}}')
[[ -n "$node_ip" ]] || fail "could not find the kind node's address"
URL=http://$node_ip:30181
kubectl -n "$NS" apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Service
metadata:
  name: schema-registry-check
spec:
  type: NodePort
  externalTrafficPolicy: Local
  selector: { app.kubernetes.io/name: schema-registry, app.kubernetes.io/instance: schema-registry }
  ports: [{ port: 8081, nodePort: 30181 }]
YAML
wait_for_registry() { # waits for the registry to answer through the NodePort
  for _ in $(seq 1 30); do curl -fsS --max-time 5 "$URL/subjects" >/dev/null 2>&1 && return 0; sleep 1; done
  fail "the registry did not answer at $URL"
}
wait_for_registry
curl -sS -X PUT -H 'content-type: application/vnd.schemaregistry.v1+json' -d '{"compatibility":"BACKWARD"}' "$URL/config/check-curl-value" >&2 || true
echo >&2
node --import tsx scripts/registry-check.ts before "$URL" "$WORK/state.json" || fail "the platform's registry calls"

# One node gone (the highest, which a scale-down removes), the registry still answers.
kubectl -n "$NS" scale statefulset schema-registry --replicas=2 >/dev/null
kubectl -n "$NS" wait --for=delete pod/schema-registry-2 --timeout=120s >/dev/null || fail "schema-registry-2 did not stop"
wait_for_registry
node --import tsx scripts/registry-check.ts after "$URL" "$WORK/state.json" || fail "the registry with a node gone"
kubectl -n "$NS" scale statefulset schema-registry --replicas=3 >/dev/null
kubectl -n "$NS" rollout status statefulset schema-registry --timeout=5m >/dev/null || fail "the third node did not come back"
ok "the third node is back"

# Network policy: the majid namespace reaches the registry, the default one doesn't.
probe() { # namespace -> exit code of an HTTP call to the registry from a new pod there
  kubectl -n "$1" run "sr-probe-$RANDOM" --image="majid-services:$TAG" --image-pull-policy=IfNotPresent --restart=Never --rm -i --quiet \
    --command -- node -e "
      setTimeout(() => fetch('http://schema-registry.$NS.svc:8081/subjects', { signal: AbortSignal.timeout(5000) })
        .then((r) => process.exit(r.ok ? 0 : 3)).catch(() => process.exit(2)), 5000);" >/dev/null 2>&1
}
probe majid || fail "a pod of the majid namespace could not reach the registry"
if probe default; then fail "a pod of the default namespace reached the registry (network policy not applied?)"; fi
ok "network policy: the majid namespace reaches the registry, the default namespace doesn't"

kubectl -n "$NS" delete service schema-registry-check >/dev/null
helm uninstall schema-registry -n "$NS" --wait >/dev/null
kubectl -n "$NS" delete pvc -l app.kubernetes.io/name=schema-registry --wait=false >/dev/null
ok "uninstalled"
