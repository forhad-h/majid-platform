# Kustomize overlays (plan 15)

Each overlay renders the Helm chart (`deploy/helm/majid`) with its own values and
adds what the chart leaves to the environment. Build with Helm enabled:

    kubectl kustomize --enable-helm deploy/kustomize/overlays/dev

- `base/`: disruption budgets for the services that take traffic.
- `overlays/dev`: everything in the cluster, data stores included (namespace `majid-dev`).
- `overlays/prod`: managed data stores from Terraform (`deploy/terraform/aws`),
  secrets from Vault, more replicas, images from the registry (namespace `majid`).

Argo CD syncs these paths (`deploy/argocd`); it needs `--enable-helm` in its
`kustomize.buildOptions`.
