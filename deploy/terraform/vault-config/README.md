# Vault setup for Ibn Majid

Applied after `deploy/terraform/aws`, once Vault is running and initialized. Not applied yet: no cloud account.

```sh
kubectl -n vault exec vault-0 -- vault operator init   # once; keep the recovery keys and root token offline
kubectl -n vault port-forward svc/vault 8200 &
export VAULT_ADDR=https://127.0.0.1:8200 VAULT_CACERT=store-ca.crt VAULT_TOKEN=...
terraform init -backend-config=env/prod.s3.tfbackend
terraform apply -var-file=prod.tfvars
# The secrets themselves, by hand, so they never enter Terraform's state (database
# users come from Vault's database secrets engine, so no DATABASE_URL here):
vault kv put secret/majid/prod CLICKHOUSE_PASSWORD=... MQTT_SERVICE_USERS=... MQTT_BRIDGE_PASSWORD=... \
  MQTT_ADMIN_KEY=majid-bridge MQTT_ADMIN_SECRET=<deploy/terraform/aws output emqx_admin_secret>
```

`store-ca.crt` is `terraform output -raw store_ca_cert` from `deploy/terraform/aws`.

Database users: with `database_address` (deploy/terraform/aws's output
`timescale_vault_address`) and `TF_VAR_database_admin_password` set to the stores
secret's `timescale_vault_password`, Vault signs in to TimescaleDB as `vault`,
rotates that role's password at once (the one in Terraform's state then no longer
works), and issues each pod a user of its own from `database/creds/majid`: a member
of `majid` that acts as `majid`, so what it creates belongs to `majid`. A lease lasts
`database_user_ttl` (1 hour) and the agent renews it, up to `database_user_max_ttl`
(1 day); before then the agent fetches a new user and the service restarts with it
(the chart's `secrets.vault.database`). `scripts/vault-kind.sh` checks all of it on kind.
