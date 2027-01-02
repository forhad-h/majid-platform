# Production deployment guide

How to take Ibn Majid from this repository to a production environment on AWS,
one region or several. Every step uses files in this repository; the sections say
which. **None of this has been applied to a real cloud yet:** the Terraform is
validated, the chart installs and passes its checks on kind, and the multi-region
and chaos behaviour was measured on one machine
([chaos report](chaos-reports/2026-12-24.md)). Treat the first real deployment as
the test of this guide.

## What you need

| What | Why | Where it is used |
| --- | --- | --- |
| An AWS account and an S3 bucket for Terraform state | the network, EKS, MSK and ElastiCache | `deploy/terraform/aws` |
| A container registry (GHCR by default) | the two images, published scanned and signed by `.github/workflows/images.yml` (run by hand with the version) before the first deploy: the cluster runs only signed ones (Kyverno, `deploy/helm/image-policy`) | `deploy/kustomize/overlays/prod/values.yaml` |
| TimescaleDB (managed, such as Timescale Cloud, or self-run) with PostGIS and h3 | positions and history | `DATABASE_URL` |
| ClickHouse (managed or self-run) | 400-day analytics | `CLICKHOUSE_URL` |
| A schema registry: Redpanda's, which `deploy/terraform/aws` installs in the data namespace (`deploy/helm/schema-registry`, three nodes) | v2 Protobuf telemetry, ids shared across regions | `SCHEMA_REGISTRY_URL` |
| An MQTT broker if vehicles use MQTT: EMQX, which `deploy/terraform/aws` installs in the data namespace (`deploy/helm/emqx`, three nodes), its device listener behind an internet-facing NLB once you give it the certificates (`mqtt_device_tls`) | the fleet bridge | `MQTT_URL`, the bridge's `MQTT_ADMIN_URL`, `networkPolicy.mqttAuthFrom` |
| HashiCorp Vault with the Kubernetes auth method | `DATABASE_URL`, `CLICKHOUSE_PASSWORD`, and for the MQTT bridge `MQTT_SERVICE_USERS`, `MQTT_BRIDGE_PASSWORD`, `MQTT_ADMIN_KEY` and `MQTT_ADMIN_SECRET` | the chart's `secrets.vault` |
| Argo CD | GitOps sync of the overlays | `deploy/argocd` |
| An OpenTelemetry Collector and OpenObserve (or any OTLP backend) | traces, metrics, logs; the alert rules in `infra/observability/alerts` notify `OBS_ALERT_WEBHOOK_URL` (your paging or chat webhook) once imported with `alerts.mjs` | `otel.endpoint` |
| An OIDC provider (Keycloak, Auth0, Entra ID, Cognito) with a `majid-api` audience, `dispatcher` / `admin` roles and a public `majid-web` client (code flow with PKCE, redirect `https://<map host>/auth/callback`); `infra/keycloak/majid-realm.json` is the dev pattern | sign-in on the map and the query API, so the audit log records who changed what | `OIDC_ISSUER`, `QUERY_API_AUTH` in the overlay's `config`; `web.oidc.issuer` for the map (read at start) |
| A device CA you control | mTLS device identity | the gateway's `GATEWAY_TLS_*` |

`deploy/terraform/aws` brings up TimescaleDB, ClickHouse, Vault, the schema
registry and the MQTT broker with the network, EKS (with the EBS CSI driver and a
gp3 default storage class for the pods that keep data), MSK and ElastiCache.

## 1. Infrastructure (Terraform)

```bash
cd deploy/terraform/aws
cp staging.tfvars.example prod.tfvars        # region, environment, sizes
terraform init -backend-config="bucket=<state bucket>" -backend-config="key=majid/prod.tfstate" -backend-config="region=<region>"
terraform plan -var-file=prod.tfvars
terraform apply -var-file=prod.tfvars
terraform output                             # cluster_name, msk_bootstrap_brokers, redis_url
aws eks update-kubeconfig --name "$(terraform output -raw cluster_name)"
```

Vehicles on MQTT connect to the broker's device listener (8883) with a certificate
from the device CA. Give Terraform the device CA and the broker's certificate and
key for the public MQTT name (for example `mqtt.example.com`) before the apply;
without them the broker stays inside the cluster. The key is kept in the Terraform
state, so keep the state bucket encrypted and its access narrow:

```bash
export TF_VAR_mqtt_device_tls="$(jq -n --rawfile ca device-ca.crt --rawfile cert mqtt.crt --rawfile key mqtt.key \
  '{ca_cert: $ca, cert: $cert, key: $key}')"
```

`terraform output mqtt_devices_hostname` is the device listener's load balancer,
for the public MQTT name (`mqtt_public_dns` in `deploy/terraform/regions`, or your
own DNS record).

MSK is created with `auto.create.topics.enable = false`; the chart's setup job
creates the topics. Sizing: the load test stored about 60,000 events a second on 4
CPUs running everything ([baseline](load-tests/2026-12-23-baseline.md)), with
TimescaleDB the largest consumer; size the database first.

## 2. Images

```bash
docker build -t ghcr.io/<owner>/majid-services:<version> .
docker build -f deploy/docker/web.Dockerfile -t ghcr.io/<owner>/majid-web:<version> .
docker push ghcr.io/<owner>/majid-services:<version>
docker push ghcr.io/<owner>/majid-web:<version>
```

Set the repositories and tag in `deploy/kustomize/overlays/prod/values.yaml`.

## 3. Secrets (Vault)

Write the two values the services need, and a role for the `majid` namespace:

```bash
vault kv put secret/majid/prod DATABASE_URL='postgres://...' CLICKHOUSE_PASSWORD='...'
# With MQTT: the bridge's service logins and the broker's REST API key (Terraform's output),
# which the bridge uses to disconnect revoked devices.
vault kv patch secret/majid/prod MQTT_SERVICE_USERS='...' MQTT_BRIDGE_PASSWORD='...' \
  MQTT_ADMIN_KEY=majid-bridge MQTT_ADMIN_SECRET="$(terraform -chdir=deploy/terraform/aws output -raw emqx_admin_secret)"
vault write auth/kubernetes/role/majid bound_service_account_names=default \
  bound_service_account_namespaces=majid policies=majid-read ttl=1h
```

With `secrets.vault.enabled`, the Vault Agent injector writes them to
`/vault/secrets/env` and every container sources it at start
([ADR 0014](adr/0014-kubernetes.md)).

## 4. Configure the prod overlay

In `deploy/kustomize/overlays/prod/values.yaml`, replace the placeholders:
`external.kafkaBrokers` (from `msk_bootstrap_brokers`), `external.redisUrl` (from
`redis_url`), the schema registry, ClickHouse and MQTT addresses, the ingress host
and `otel.endpoint`. `KAFKA_SSL: "true"` is already set for MSK.

Device identity: the gateway terminates mTLS itself. The prod overlay turns it on
(`services.ingest-gateway.mtls`) and puts the gateway behind an internet-facing
NLB that passes TLS through: devices on 8443, and on 9080 the plain `/readyz` that
the probes and Route 53's health checks use. Before the first sync, create the
Secret it mounts, with the gateway's certificate for the name devices use (for
example `ingest.example.com`), its key, and your device CA:

```bash
kubectl -n majid create secret generic majid-gateway-tls \
  --from-file=tls.crt=gateway.crt --from-file=tls.key=gateway.key --from-file=ca.crt=device-ca.crt
```

CI runs the gateway this way on kind (`scripts/gateway-mtls-kind.sh`). Register
each device in every region it may reach:

```bash
DATABASE_URL=... npm run devices -- add van-0001 --source fleet-http --pin <certificate sha256> --public-key <ed25519 public key, base64>
```

## 5. Install with Argo CD

```bash
kubectl apply -n argocd -f deploy/argocd/argocd-cm-patch.yaml   # merge into argocd-cm
kubectl apply -n argocd -f deploy/argocd/project.yaml -f deploy/argocd/majid-prod.yaml
```

`majid-prod` follows the `prod` branch and syncs when someone presses Sync. The
chart's setup job migrates the database, creates the topics, registers the
schema and creates the ClickHouse tables; every service waits for it.

Without Argo CD: `kubectl kustomize --enable-helm deploy/kustomize/overlays/prod | kubectl apply -f -`.

## 6. More than one region

Each region is its own stack from `deploy/terraform/aws`, with its own state, and
`deploy/terraform/regions` links them:

1. Give each region its own address range and the other regions' ranges:
   `vpc_cidr` and `peer_cidrs` (`deploy/terraform/aws/prod-eu.tfvars.example`,
   `prod-us`, `prod-ap`). Apply each region with its own backend key. Kafka (9094)
   and the schema registry port (8081) then accept the other regions.
2. Apply `deploy/terraform/regions` (`prod.tfvars.example`) once per region,
   with `-var this_region=<name>` and a state of its own, last region first. It
   reads every region's state; each region asks the earlier ones to peer and
   accepts the later ones' requests, routes to every other range, and shares its
   private zone (`<environment>.internal`) with every other VPC. Any number of
   regions works this way: a new region goes at the end of the list, then its
   links are applied, then every earlier region's again. Each apply's
   `mirror_sources` output gives that region's MirrorMaker 2 the other regions'
   Kafka bootstrap brokers, and `region_names` gives the order.
3. Open each region's schema registry to the other regions with the chart's
   `crossRegionRegistry`: an internal NLB (AWS Load Balancer Controller) that
   accepts only the other regions' ranges (`from`, the region's `peer_cidrs`),
   and a network policy on the registry pods that does the same, with the
   callers' addresses kept. `healthCheckFrom` lets the NLB's health checks in
   (the region's private subnets); `selector` and `namespace` name the registry
   when it runs outside the release. Example:
   `deploy/helm/majid/values-region-example.yaml`. Then list every region's
   registry address, in the agreed order, in every release's
   `region.schemaRegistries`. The kind demo checks the same Service from outside
   the cluster: a caller in the allowed range reads the subjects, one outside it
   gets nothing.
4. Repeat steps 2 to 5 per region (one EKS cluster, MSK and Redis each), then for
   each region's release:
   - Set `region.name` and `region.all` (the same list everywhere).
   - Write one MirrorMaker 2 properties file for all regions with
     `mirrorMaker2Properties` from `bayt-al-hikma/failover` (each region's MSK
     bootstrap servers, `security.protocol = SSL` per region), and set
     `region.mirror.enabled` and `region.mirror.properties`. Example:
     `deploy/helm/majid/values-region-example.yaml`.
   - Give edge agents every region's gateway in order of preference:
     `EDGE_GATEWAY_URLS=eu=https://eu.example:8443/v1/telemetry,us=https://us.example:8443/v1/telemetry`.
   - For devices that know one address: set `services.ingest-gateway.healthPort`
     (e.g. 9080) and expose it on the gateway's load balancer with the device
     port, then set `public_dns` in `deploy/terraform/regions` (the zone, the
     name and each region's load balancer hostname) and apply the links again.
     The name answers with the nearest region whose gateway can publish.

Each region then stores the whole fleet, devices fail over between regions on
their own, and MirrorMaker 2 restarts itself when its copies stop moving
([ADR 0016](adr/0016-multi-region.md), [ADR 0017](adr/0017-chaos.md)). Schemas,
vehicle state, geofences and devices are shared between regions by the state
mirror.

## 7. Check it

| Check | How | Expect |
| --- | --- | --- |
| Pods ready | `kubectl get pods -n majid` | all `Running`, setup job `Completed` |
| A fix end to end | post one to the gateway, read `/v1/assets/<key>/history` from the query API | the fix, within seconds |
| Gateway readiness | `GET /readyz` on each gateway | `200 {"status":"ready","region":...}` |
| Copies flowing | `rpk topic consume <other-region>.telemetry.raw` or the MirrorMaker 2 probe | new records every second |
| Telemetry | OpenObserve, the overview dashboard (`make obs-dashboards` imports it) | requests, stored fixes, no errors |
| Chaos | Chaos Mesh with `deploy/chaos/*.yaml`, one at a time | the outcomes in `deploy/chaos/README.md` |

## Runbook

| Situation | What to do |
| --- | --- |
| A region is down | Nothing at once: devices with `EDGE_GATEWAY_URLS` move within seconds and buffer otherwise. When it is back, its MirrorMaker 2 and writer catch up; check the copies are moving. |
| A region is behind (fixes missing there only) | Look at its MirrorMaker 2: the liveness probe restarts it when no copy has moved for about 30 s; restart it by hand if the probe is off. |
| Messages on the DLQ | `npm run dlq -- list`, fix the cause, `npm run dlq -- replay --error TEXT --yes`. |
| The gateway's certificate or the device CA changes | Put the new files in the `majid-gateway-tls` Secret (`kubectl create secret ... --dry-run=client -o yaml \| kubectl apply -f -`). The gateways serve them within about a minute, without a restart. For a new device CA, put both CAs in `ca.crt` until every device has moved. |
| A device is lost or compromised | `npm run devices -- revoke <id>` in every region; `npm run devices -- audit` shows who changed what. |
| The writer falls behind | Add writer replicas (up to the partition count, 12) and check TimescaleDB CPU first. |
