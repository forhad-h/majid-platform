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
   ElastiCache Redis. TimescaleDB needs an extension RDS lacks (TimescaleDB), so it
   and ClickHouse run on EC2 (see the update of 2026-12-30). The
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
  Vault's own setup. (Network policies came on 2026-12-24, TimescaleDB and
  ClickHouse in Terraform on 2026-12-30.)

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

## Update, 2026-12-30: the fleet broker's device listener in the chart

`infra.emqx.deviceListener` turns on the in-cluster EMQX's mTLS listener (8883), as
in the dev stack: a vehicle needs a certificate from the device CA, its common name
becomes the MQTT username, and the MQTT bridge decides at sign-in (registered,
active) and per topic. `certSecret` names a Secret with `ca.crt` (the device CA),
`tls.crt` and `tls.key` (the broker's own certificate). A `-emqx-devices` Service
(type and annotations in values, ClusterIP by default) exposes 8883, and a network
policy lets `networkPolicy.mqttDevicesFrom` (anywhere when empty) reach that port
and no other broker port. Without the listener the broker's default TLS listener is
off.

`infra.emqx.adminApi` (on by default) loads an API key into the broker from the
release secret (`EMQX_API_KEYS`, a bootstrap line `key:secret:administrator`) and
gives every service `MQTT_ADMIN_URL`, `MQTT_ADMIN_KEY` and `MQTT_ADMIN_SECRET`, so
the bridge's revocation watch (ADR 0006) runs in the cluster too. An existing
secret needs those three keys when the in-cluster broker is on.

The kind demo now installs the broker and the bridge with the listener, using the
dev PKI as the Secret. A registered device connects from a pod with its
certificate, its fix reaches the query API, and when it is revoked while
connected the bridge disconnects it and the audit log records `device.disconnected`.

## Update, 2026-12-30: TimescaleDB and ClickHouse in Terraform

`deploy/terraform/aws/databases.tf` adds both stores, written and validated, not
applied (no AWS account yet).

- **EC2, not a managed service.** RDS has no TimescaleDB, and Timescale Cloud or
  ClickHouse Cloud need accounts and API keys of their own. Each store is one
  instance (Ubuntu 24.04, `r7i.xlarge` by default) in a private subnet, reached
  only from the cluster's security group, with SSM for a shell instead of SSH.
- **Data on its own volume.** Each store's data is on an encrypted gp3 EBS volume
  that outlives the instance (`prevent_destroy`), snapshotted daily by Data
  Lifecycle Manager and kept a week (`store_snapshot_days`). A changed image or boot
  script never replaces an instance by itself.
- **First boot.** `cloud-init/timescaledb.sh.tftpl` installs PostgreSQL 16 with
  TimescaleDB and PostGIS (as the dev stack's image), tunes it, puts the data
  directory on the volume and creates the `majid` login and database with the
  extensions; `cloud-init/clickhouse.sh.tftpl` installs ClickHouse 24.8 with its
  data on the volume and a `majid` user, the default user answering locally only.
  Both are safe to run again. `cloud-init/check.sh` renders them with sample values
  and runs `bash -n` and shellcheck in the deploy check.
- **TLS only, verified.** Terraform makes a private CA and a server certificate for
  each store's name in a private Route 53 zone (`timescale.majid-<env>.internal`).
  PostgreSQL takes `hostssl` connections only; ClickHouse is reached on 8443. The
  chart's `external.storeCaCert` mounts the CA in every pod and sets
  `NODE_EXTRA_CA_CERTS`, so `DATABASE_URL` uses `sslmode=verify-full` and
  `clickhouseUrl` is https.
- **Secrets.** Passwords and the server keys are generated by Terraform and kept in
  one Secrets Manager secret that only the store instances' role may read; copy the
  passwords into the Vault path. They are also in the Terraform state, which the
  S3 backend must encrypt.
- **Still open.** One instance each, so a lost instance means restoring from the
  last snapshot (up to a day of data, less what the outbox and Kafka replay).
  Streaming replicas for TimescaleDB and a ClickHouse replica pair are the next
  step for production; certificates are renewed by applying again and re-running
  the boot script's certificate step.

