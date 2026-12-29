# ADR 0014: Kubernetes, infrastructure as code and GitOps

Date: 2026-12-24 · Status: accepted

## Context

Plan 15: container images, Helm charts, Kustomize overlays, Terraform for a cloud
environment, Argo CD for GitOps and Vault for secrets, with `helm install`
bringing the platform up on a local kind cluster. Ibn al-Haytham and Ibn Sina each
keep their own deployment files (a Helm chart, Kustomize overlays); nothing there
is general enough to share, so this stays in the repository.

## Decisions

1. **One services image.** `Dockerfile` installs the workspaces once and runs any
   service from TypeScript with tsx (now a runtime dependency), so a Deployment
   picks its service by the entry point it passes. The map has its own image
   (`deploy/docker/web.Dockerfile`): the Vite build behind nginx, which forwards
   `/api` and `/live` like Vite's dev proxy. Bundling the services (smaller,
   faster start) can come later.
2. **One chart, services as values.** `deploy/helm/majid` renders a Deployment
   (and a Service when it has a port) for each entry under `services`, all with
   the same environment: store addresses, `config`, and `DATABASE_URL` and
   `CLICKHOUSE_PASSWORD` from a Secret. A setup Job runs migrations, topics, schema
   registration and the ClickHouse tables for each release; every service waits in
   init containers (`packages/db/src/cli/wait.ts`,
   `packages/kafka/src/cli/wait-topics.ts`) until those are done, instead of
   crash-looping. With `infra.enabled` (the default) the chart also runs
   single-replica Redpanda, TimescaleDB, Redis and ClickHouse (EMQX optional) for
   development.
3. **Vault by injection.** With `secrets.vault.enabled`, pods carry Vault Agent
   annotations; the agent renders the two secrets as `export` lines, which each
   container sources before starting. No Secret object is made.
4. **Overlays render the chart.** `deploy/kustomize/overlays/{dev,prod}` each
   render the chart with their own values (Kustomize `helmCharts`) and add the
   base's disruption budgets. Prod turns infra off, points at managed stores,
   turns on Vault, Kafka TLS and more replicas.
5. **Terraform for AWS.** `deploy/terraform/aws`: a VPC over three zones, EKS with
   a managed node group, MSK (Kafka with transactions, no auto-created topics) and
   ElastiCache Redis. TimescaleDB needs extensions RDS lacks (TimescaleDB, PostGIS,
   h3), so it runs as Timescale Cloud or in the cluster; ClickHouse likewise. The
   backend is S3, configured per environment. Nothing has been applied: that needs
   an AWS account.
6. **Argo CD.** `deploy/argocd`: a project limited to this repository and the two
   namespaces, dev following `main` with automatic sync, prod following a `prod`
   branch and syncing by hand.

## Consequences

- CI (`deploy` job) validates the chart, overlays, Argo CD apps and Terraform,
  builds both images, then runs `scripts/kind-demo.sh`: `helm install` on kind,
  one fix in through the gateway, out of the query API and the map's `/api`.
- The images ran against the dev stack (setup, wait, gateway, writer, position
  cache, query API, map); a kind cluster cannot start in the build sandbox, so the
  cluster demo runs in CI.
- Not yet: images pushed to a registry, a schema registry and EMQX for prod,
  Timescale and ClickHouse in Terraform, Vault's own setup, and network policies.

## Update, 2026-12-24: network policies

The chart now ships ingress network policies (`networkPolicy.enabled`, on by
default): every pod of the release refuses traffic unless a policy allows it; the
gateway, query API, live gateway and map take traffic on their ports from
`networkPolicy.publicFrom` (anyone when empty; in production, the ingress
controller and load balancer ranges); the in-cluster stores take traffic only from
the release's own pods; the workers (writer, position cache, alert engine, relay,
sink, bridge, MirrorMaker 2) take none. Outbound traffic is not limited, because the
stores may be outside the cluster. The kind demo checks that a pod outside the
release can't reach the database and one of the release's pods can.

## Update, 2026-12-29: egress

Outbound traffic is limited too (`networkPolicy.egress.enabled`, on by default):
every pod of the release reaches only the release's own pods, the cluster DNS
(`kube-dns` in `kube-system`), and what `networkPolicy.egress.to` lists. In
development everything is inside the release, so the list is empty. The prod
overlay lists the VPC range for MSK, ElastiCache and the databases, the `data`
namespace (schema registry, ClickHouse, EMQX), the OpenTelemetry Collector, Vault,
and HTTPS outside private ranges for the OIDC issuer. Anything else a deployment
adds (OpenSky live, other regions' brokers for MirrorMaker 2, a paging webhook)
goes in that list. The kind demo checks that a pod of the release can no longer
reach a server outside it, while a pod outside the release can.
