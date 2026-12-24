# Argo CD (plan 15)

GitOps for the Kustomize overlays. Apply once to a cluster running Argo CD:

    kubectl apply -n argocd -f deploy/argocd/

- `argocd-cm-patch.yaml`: lets Argo CD render the overlays' Helm charts
  (`--enable-helm`); merge it into the `argocd-cm` ConfigMap.
- `project.yaml`: the `majid` project, limited to this repository and the two namespaces.
- `majid-dev.yaml`: follows `main` and syncs automatically (prune, self-heal).
- `majid-prod.yaml`: follows the `prod` branch, syncs only when someone presses Sync.
