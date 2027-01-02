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
- Not yet: images pushed to a registry, a schema registry and EMQX for prod.
  (Network policies came on 2026-12-24; TimescaleDB, ClickHouse and Vault in
  Terraform on 2026-12-30.)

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
- **Still open.** Certificates are renewed by applying again and re-running the
  boot script's certificate step. (One instance per store was the other gap; the
  update below adds replicas.)

## Update, 2026-12-30: replicas for both stores

`deploy/terraform/aws/databases.tf` now runs five store nodes, written and
validated, not applied.

- **TimescaleDB: a primary and a hot standby** in another zone
  (`timescale-replica.majid-<env>.internal`). The standby copies the primary with
  `pg_basebackup` at first boot and then follows it by streaming replication over
  TLS (the `replicator` login, `hostssl replication` only, the primary checked
  against the stores' CA). A replication slot keeps the WAL the standby still needs,
  capped at 50 GB (`max_slot_wal_keep_size`) so a lost standby can't fill the
  primary's disk. The standby answers reads (`database_replica_url`). Losing the
  primary took a manual promotion (`SELECT pg_promote()` on the standby); see the
  update on automatic failover below, which replaced it.
- **ClickHouse: two replicas behind an internal load balancer**
  (`clickhouse.majid-<env>.internal`, health-checked on `/ping`), in two zones.
  They share the `majid` database with the Replicated engine, so the setup job's
  tables exist on both. With `CLICKHOUSE_REPLICATED=1` (prod overlay) the analytics
  migrations turn each MergeTree engine into its Replicated variant, so rows reach
  both replicas; the dev stack keeps one server and plain engines. ClickHouse Keeper
  coordinates them, on three voters (inside both replicas, plus `keeper-3`, a small
  third instance), so it survives losing any one node. Replicas fetch parts from each
  other over HTTPS (9010, with a shared interserver password) and Keeper's Raft and
  client connections use TLS; every node checks the others against the stores' CA.
- **Checked in containers.** `make terraform-clickhouse-check` (also in CI's
  `deploy` job) runs the rendered ClickHouse and Keeper settings in containers with
  a throwaway CA: Keeper reaches a quorum over TLS, the migrations make replicated
  tables, rows and rollups written on either replica reach the other, and a write
  made while one replica is down reaches it when it returns. Writing it found three
  settings errors that `terraform validate` couldn't: the HTTP and HTTPS interserver
  ports can't both be set, Keeper's Raft TLS needs the CA in the server settings,
  and Raft must listen on IPv4 where IPv6 is off. The TimescaleDB standby steps were
  run by hand the same way (copy over TLS with `verify-full`, streaming, slot active,
  standby read-only), which added `--checkpoint=fast` so the first copy doesn't
  wait for a scheduled checkpoint.
- **Consequences.** The analytics sink asks ClickHouse which fixes it already holds
  before inserting (ADR 0008); right after a replica switch the other replica can lag
  for a moment, so a batch redelivered then can be counted twice in the rollups
  (`npm run analytics:rebuild` repairs it). Everything stays one region's stores;
  ADR 0016 covers regions.

## Update, 2026-12-30: Vault in Terraform

Written and validated, not applied.

- **Vault on EKS** (`deploy/terraform/aws/vault.tf`): the official chart, pinned,
  installed by Terraform's Helm provider into the `vault` namespace. Three servers
  share integrated Raft storage, so losing one keeps Vault up. AWS KMS unseals
  them, so a restarted pod comes back without anyone typing unseal keys; the pods
  reach KMS through EKS Pod Identity, with no keys stored anywhere. The listener
  and Raft joins take TLS only, with a certificate from the stores' CA. Data and
  audit logs each have their own volume.
- **The services trust it.** Terraform puts the CA in the `vault-ca` Secret of the
  `majid` namespace, and the prod overlay's Vault annotations point the agents at
  it (`tls-secret`, `ca-cert`).
- **What Vault holds** (`deploy/terraform/vault-config`, a second configuration
  applied once Vault is initialized): a kv-v2 mount at `secret/`, a policy that
  reads only `secret/data/majid/<env>`, Kubernetes sign-in whose `majid` role gives
  that policy to the release namespace's pods (what the chart's annotations ask
  for), and a file audit log. The secret values themselves are written by an
  operator with `vault kv put`, so they never enter Terraform's state; its README
  has the steps, including `vault operator init`, whose recovery keys and root
  token stay offline.
- **Checks.** The deploy check validates both configurations, renders the chart
  values and checks them (TLS, three servers joining, KMS unseal), and in CI also
  renders the pinned chart with those values and validates the manifests.
- **Open.** One Terraform configuration both makes the cluster and installs into
  it, so the first apply needs the cluster to come up before the Helm and
  Kubernetes providers connect (apply with `-target=aws_eks_node_group.default`
  first, or split the Vault release out if that proves awkward). Vault's own
  certificate is renewed like the stores' (apply again, then restart the pods).

## Update, 2026-12-30: automatic TimescaleDB failover

The TimescaleDB primary and standby of the previous update needed a person to
promote the standby. Patroni now does it (still written and validated, not
applied).

- **Patroni on both TimescaleDB nodes** (`timescale-1`, `timescale-2`, two zones)
  runs PostgreSQL: it bootstraps one node, clones the other as a streaming standby
  through a replication slot, and promotes the standby by itself when the primary
  stops renewing its leader lock (30 seconds). The old primary rejoins as a standby
  when it returns, rewound with `pg_rewind` if it had diverged (data checksums and
  `wal_log_hints` allow that).
- **Nothing acknowledged is lost.** Synchronous mode makes each commit wait for the
  standby while the standby is up; a standby more than 1 MB behind is never
  promoted. With the standby down the primary carries on alone, so losing one node
  never stops writes.
- **The leader lock lives in etcd**, three members: both TimescaleDB nodes and
  `witness-3` (the former `keeper-3`, which now holds the third etcd member as well
  as the third ClickHouse Keeper voter). Peers and clients use TLS with certificates
  checked against the stores' CA.
- **Clients follow the primary.** An internal load balancer answers on
  `timescale.majid-<env>.internal`: port 5432 goes to whichever node Patroni's REST
  API calls the primary (`/primary`, health-checked every 10 seconds), and 5433 to
  the standby (`/replica`) for reads that may lag. Connections to a node that stops
  being primary are cut, so services reconnect to the new one; the services already
  retry a failed write (the writer commits Kafka offsets only after the database
  write). `DATABASE_URL` keeps `sslmode=verify-full`: both nodes' certificates also
  name `timescale.majid-<env>.internal`.
- **Checked in containers.** `make terraform-timescale-check` (also in CI's `deploy`
  job) runs the rendered etcd and Patroni settings in containers with a throwaway
  CA: the cluster forms over TLS, the standby becomes synchronous, 50 rows are
  committed, the primary is killed, Patroni promotes the standby (32 seconds in the
  first run), all 50 rows are there and the new primary takes writes, and the old
  primary rejoins as a standby with every row. It found two errors in the settings:
  Patroni's own connections went over TCP to `localhost`, whose name the node's
  certificate doesn't carry, so bootstrap failed, and so did the standby's check of
  its own replication position, which kept it from ever taking over. Both now use
  the Unix socket. The check waits until Patroni has recorded the standby as
  synchronous in etcd before killing the primary: Patroni promotes only that
  standby, and in the second or so after PostgreSQL first reports it synchronous a
  failover would wait for a person.
- **Recovery time** is about the lock's 30 seconds plus up to 20 seconds for the load
  balancer's health checks. Writes in that window fail and are retried.
- **With the services running** (2026-12-31): `make terraform-timescale-services-check`
  (CI's `deploy` job, after the images are built) puts the platform on the same
  containers. A TCP load balancer stands in for the AWS one: the same health check
  (Patroni's `/primary` every 10 s, two failures down, two passes up) and connections
  cut on a node that goes unhealthy. The gateway and writer connect as in AWS
  (`timescale.<zone>`, `sslmode=verify-full`). A van reports every 100 ms through
  the gateway while the primary is killed. In local runs the load balancer reached
  the new primary 37 to 48 seconds after the kill, every fix the gateway accepted
  (about 520) was stored, and neither service restarted. The check fails if either
  restarts, since a restart can hide a service that stopped working. It found three
  faults, now fixed:
  - **Every service crashed** when an idle database connection dropped: the
    connection pool's error event had no listener. `createPool` now notes it and
    the pool opens a new connection.
  - **A consumer could stop for good while its process stayed up.** kafkajs doesn't
    restart a consumer after an error it doesn't recognise, such as a database
    error thrown from the handler. The writer now waits out a database outage
    inside the batch, heartbeating so it keeps its partitions and committing
    nothing until the batch is stored. Every consumer service (writer, state
    mirror, analytics sink, position cache, alert engine) now ends its process if
    its consumer stops for good, so it is restarted.
  - **A new connection could wait forever** when it landed on the node that had
    just gone. Connections now give up after `DATABASE_CONNECT_TIMEOUT_MS` (10 s)
    and use TCP keepalive.
- **With the alert engine and analytics sink too** (2026-12-31): the same check
  now also runs the alert engine and the analytics sink, with a ClickHouse. The van
  goes in and out of a geofence every 2 s. The check fails unless every accepted
  fix is also in ClickHouse and every crossing among them raised exactly one
  alert. It found one more fault, now fixed: **alerts were lost during a
  failover** (19 of 25 crossings alerted). The engine updates each asset's state as
  it evaluates a batch, so when storing the batch's alerts failed, evaluating the
  batch again found nothing new. The engine now waits out a database outage in
  the batch, as the writer does (`retryTransient`, moved to `@majid/db`). If a
  batch still can't be finished, its assets are put back as they were before it,
  so the next try raises the same alerts, which are stored once. In the local run,
  the load balancer moved after 43 s; all 511 fixes were stored in both stores,
  all 25 crossings alerted once each, and no service restarted. ClickHouse itself
  doesn't fail over in this check; its two replicas were checked on their own
  (2026-12-30).

## Update, 2026-12-30: Vault run for real on kind

`make vault-kind` (also in CI's `deploy` job, after the kind demo and the Chaos
Mesh experiments) runs the Vault setup above against a real Vault, on the kind
cluster:

- The hashicorp/vault chart at the version Terraform pins, with the values
  Terraform renders (`vault-values.yaml.tftpl`): three Raft servers, TLS from a
  throwaway CA standing in for the stores' CA, with the certificate names
  `vault.tf` gives. There is no KMS on kind, so the template leaves the seal out
  when `kms_key_id` is empty and the script initializes Vault with one key share
  and unseals each server; the check is that all three join over TLS as voters.
- `deploy/terraform/vault-config` applied with Terraform through a port-forward
  (local state instead of S3), then the secrets written with `vault kv put`, as
  the README says an operator does.
- The release upgraded to `secrets.vault.enabled` with the prod overlay's
  annotations (CA from `vault-ca`) and its egress rule to the `vault` namespace:
  every pod becomes ready with its env file from the agent and no Kubernetes
  Secret, and a fix still goes from the gateway to the query API.
- Kubernetes sign-in as role `majid` works for the release's service account and
  is refused for another namespace's, and the audit log records the sign-ins.

Before this, the only check outside Kubernetes was a local Vault container: every
resource applies there except the Kubernetes sign-in config, which needs Vault
inside a cluster (it reads the pod's service account CA).

## Update, 2026-12-31: database users from Vault

The services no longer share one database password from the kv path. With the
chart's `secrets.vault.database` (on in the prod overlay), each pod gets a
TimescaleDB user of its own from Vault's database secrets engine
(`deploy/terraform/vault-config`, `database_address`):

- **Vault's own sign-in.** Vault connects as `vault`, a role cloud-init creates once
  (CREATEROLE, admin of `majid`; its first password is in the stores secret), and
  rotates that password as soon as it is configured, so afterwards only Vault knows it.
  cloud-init never resets it.
- **The users.** Each is a member of `majid` and acts as `majid` (`SET role` on sign-in),
  so tables a migration creates still belong to `majid`. pg_hba admits members of
  `majid` (`+majid`). A lease lasts an hour and the pod's agent renews it, up to a
  day. When a lease ends, Vault ends that user's sessions and drops it.
- **Changing users under a running service.** A process can't swap its connection
  string, so the chart sets `MAJID_SECRETS_FILE` and `createPool` watches that file.
  Before the user's lease reaches its maximum, the agent fetches a new user and
  rewrites the file. The service sees a new `DATABASE_URL` and shuts down as on
  SIGTERM (consumers commit offsets only after their writes, so nothing is lost),
  and Kubernetes restarts the container, which signs in as the new user.
  The agent's cache is on (`agent-cache-enable`), so the sidecar keeps the user the
  init container fetched. Without it the sidecar fetched a second user at once, and
  every service restarted once just after it started.
- **Checked on kind** (`make vault-kind`, CI): the release's in-cluster TimescaleDB
  lets the `vault` namespace in (`networkPolicy.databaseFrom`), and vault-config is
  applied with 60-second leases and a 3-minute maximum. The services sign in as
  Vault-issued users and none as `majid`, and Vault's first password no longer works.
  No service restarts on its way up. The writer moves to a new user and restarts once, its old user is dropped, and fixes
  still go in. On kind `majid` is a superuser, so `vault` is one too; in AWS it is not.


## Update 2027-01-01: scanned, signed images

Every CI run scans both images with Trivy (`scripts/image-scan.sh`) and fails on a
HIGH or CRITICAL vulnerability that a fixed package exists for; those with no fix
yet are listed, and reviewed exceptions go in `.trivyignore` with a reason and a
date. It also writes each image's CycloneDX SBOM. The first scan found the base
images behind on security updates and most of the services image's findings in
npm's own bundled packages, which nothing runs: the runtime stages now apply the
distribution's updates and the services image drops npm and corepack.

The same job pushes both images to a registry of its own on localhost, signs each
by digest and attests its SBOM with Sigstore's keyless signing (a short-lived
certificate for the workflow run through GitHub's OIDC, so there is no key to
keep), then verifies as a deploy would: signed by this repository's workflows, a
signature checked against another repository's identity refused, and an image
nobody signed refused (`scripts/image-sign.sh`). `.github/workflows/images.yml`,
run by hand for a release, does the same against GHCR with the version the prod
overlay names.

## Update 2027-01-02: only signed images run

The cluster now checks the signatures itself: `deploy/terraform/aws` installs
Kyverno and the policy in `deploy/helm/image-policy`, which admits a pod with one
of the platform's images (the prod overlay's two, `signed_images`) only when this
repository's workflows signed it through Sigstore's keyless signing and attested
its CycloneDX SBOM, and pins the pod to the verified digest, so a tag moved later
changes nothing. Other images (Redpanda, Vault, Kyverno itself) aren't covered.
`image_policy_action = "Audit"` reports instead of refusing, for a first rollout;
publish the images with `images.yml` before enforcing.

CI runs it on a kind cluster of its own (`scripts/image-policy-kind.sh`): a small
image pushed to a registry on the kind network, signed and attested by the
workflow run, runs pinned to its digest; an unsigned copy is refused by the
policy; an image outside its names still runs.

## Update 2027-01-02: a production dry run on kind

The pieces production runs were each checked alone. CI now also brings them up
together on one kind cluster (`scripts/prod-dry-run-kind.sh`, its own CI job), the
way a first deploy would:

- The platform gets the prod overlay's own values. The few that differ on kind are
  in `deploy/kind/prod-dry-run-values.yaml`, each with its reason: the stores'
  addresses, no TLS to them, one ClickHouse, small requests, a NodePort for the
  NLB, and egress to the stand-ins' namespace.
- What Terraform installs in the cluster runs with Terraform's settings: Kyverno
  with the image policy enforcing, Vault (three servers, `vault-config` applied),
  and the schema registry and MQTT broker in the data namespace.
- Only what AWS runs outside the cluster is stood in for (MSK, ElastiCache, and
  TimescaleDB and ClickHouse on EC2, in `deploy/kind/aws-stand-ins.yaml`).

The images are scanned, signed and attested by the workflow, as `images.yml`
publishes them. The check passes when:
- every container runs a signed image pinned to its digest, and an unsigned copy
  is refused in the platform's namespace;
- the platform has no Kubernetes Secret, and its pods get their database users
  from Vault;
- the setup job registered the telemetry schema in the data namespace's registry;
- a registered device over HTTPS (mTLS at the gateway) and one over MQTT (through
  the broker's device listener), both from outside the cluster, get their fixes
  to the query API;
- the gateway's health port answers from outside.

The Vault steps shared with `scripts/vault-kind.sh` moved to `scripts/lib/vault-kind.sh`.
Not in the dry run: TLS to the stores, the OIDC provider, the OpenTelemetry
Collector, Argo CD (the chart is installed with helm and the same values) and
anything on AWS itself.
