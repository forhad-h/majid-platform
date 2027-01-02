#!/usr/bin/env bash
# Plan 15: checks the deployment files without a cluster. The Helm chart lints and
# renders (default, Vault and no-infra settings); every rendered manifest, the
# Kustomize overlays and the Argo CD apps validate against the Kubernetes schemas
# (kubeconform); the Terraform is formatted and valid and the stores' boot scripts
# render and pass shellcheck (skipped if terraform or the provider registry is missing).
set -euo pipefail
cd "$(dirname "$0")/.."
CRDS='https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json'
conform() { kubeconform -strict -summary -schema-location default -schema-location "$CRDS" "$@"; }

helm lint deploy/helm/majid
helm template majid deploy/helm/majid | conform -
helm template majid deploy/helm/majid --set secrets.vault.enabled=true | conform -
# The fleet broker with its device listener and the MQTT bridge, as the kind demo installs them.
helm template majid deploy/helm/majid --set infra.emqx.enabled=true --set infra.emqx.deviceListener.enabled=true \
  --set infra.emqx.deviceListener.certSecret=majid-device-certs --set services.mqtt-bridge.enabled=true | conform -
helm template majid deploy/helm/majid -f deploy/kustomize/overlays/prod/values.yaml | conform -
# With the stores' CA from Terraform (external.storeCaCert), mounted in every pod.
helm template majid deploy/helm/majid -f deploy/kustomize/overlays/prod/values.yaml \
  --set-file external.storeCaCert=deploy/helm/majid/ci/store-ca-example.crt | conform -
helm template majid deploy/helm/majid -f deploy/kustomize/overlays/prod/values.yaml -f deploy/helm/majid/values-region-example.yaml | conform -
# The production schema registry that deploy/terraform/aws installs in the data namespace.
helm lint deploy/helm/schema-registry >/dev/null
helm template schema-registry deploy/helm/schema-registry -n data | conform -
# The production MQTT broker that deploy/terraform/aws installs in the data namespace,
# inside the cluster only and with its device listener behind a load balancer.
helm lint deploy/helm/emqx >/dev/null
helm template emqx deploy/helm/emqx -n data | conform -
helm template emqx deploy/helm/emqx -n data --set deviceListener.enabled=true --set deviceListener.certSecret=emqx-device-tls | conform -
# The admission policy (Kyverno) that lets only the signed images run.
helm lint deploy/helm/image-policy >/dev/null
helm template image-policy deploy/helm/image-policy | conform -
for overlay in dev prod; do
  kubectl kustomize --enable-helm deploy/kustomize/overlays/$overlay | conform -
done
conform deploy/argocd/*.yaml
# Chaos Mesh has no published schemas: this only checks the files parse; CI applies
# them with --dry-run=server once Chaos Mesh is installed (scripts/chaos-kind.sh).
kubeconform -strict -summary -ignore-missing-schemas deploy/chaos/*.yaml

if command -v terraform >/dev/null; then
  terraform -chdir=deploy/terraform/aws fmt -check -recursive
  deploy/terraform/aws/cloud-init/check.sh
  terraform -chdir=deploy/terraform/aws init -backend=false -input=false >/dev/null
  terraform -chdir=deploy/terraform/aws validate
  terraform -chdir=deploy/terraform/regions fmt -check -recursive
  terraform -chdir=deploy/terraform/regions init -backend=false -input=false >/dev/null
  terraform -chdir=deploy/terraform/regions validate
  # Plans the links of five regions, from several regions' side, with a mocked provider.
  terraform -chdir=deploy/terraform/regions test
  terraform -chdir=deploy/terraform/vault-config fmt -check -recursive
  terraform -chdir=deploy/terraform/vault-config init -backend=false -input=false >/dev/null
  terraform -chdir=deploy/terraform/vault-config validate
  deploy/terraform/aws/vault-values-check.sh
else
  echo "deploy check: terraform not installed, skipped"
fi
echo "deploy check: ok"
