# Vault setup for Ibn Majid

Applied after `deploy/terraform/aws`, once Vault is running and initialized. Not applied yet: no cloud account.

```sh
kubectl -n vault exec vault-0 -- vault operator init   # once; keep the recovery keys and root token offline
kubectl -n vault port-forward svc/vault 8200 &
export VAULT_ADDR=https://127.0.0.1:8200 VAULT_CACERT=store-ca.crt VAULT_TOKEN=...
terraform init -backend-config=env/prod.s3.tfbackend
terraform apply -var-file=prod.tfvars
# The secrets themselves, by hand, so they never enter Terraform's state:
vault kv put secret/majid/prod DATABASE_URL=... CLICKHOUSE_PASSWORD=... MQTT_SERVICE_USERS=... MQTT_BRIDGE_PASSWORD=...
```

`store-ca.crt` is `terraform output -raw store_ca_cert` from `deploy/terraform/aws`.
