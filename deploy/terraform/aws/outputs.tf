output "cluster_name" {
  description = "EKS cluster: aws eks update-kubeconfig --name <this>."
  value       = aws_eks_cluster.this.name
}

output "cluster_endpoint" {
  value = aws_eks_cluster.this.endpoint
}

output "msk_bootstrap_brokers" {
  description = "external.kafkaBrokers in deploy/kustomize/overlays/prod/values.yaml."
  value       = aws_msk_cluster.this.bootstrap_brokers_tls
}

output "redis_url" {
  description = "external.redisUrl in deploy/kustomize/overlays/prod/values.yaml."
  value       = "redis://${aws_elasticache_replication_group.this.primary_endpoint_address}:6379"
}

output "database_url" {
  description = "DATABASE_URL for the Vault path (the primary, whichever node it is), with PASSWORD standing for the stores secret's timescale_password."
  value       = "postgres://majid:PASSWORD@${local.timescale_host}:5432/majid?sslmode=verify-full"
}

output "timescale_vault_address" {
  description = "database_address for deploy/terraform/vault-config: where Vault creates database users (its pods hold the stores' CA)."
  value       = "${local.timescale_host}:5432/majid?sslmode=verify-full&sslrootcert=/vault/userconfig/vault-tls/ca.crt"
}

output "database_replica_url" {
  description = "The TimescaleDB standby, read-only, for reports that can lag a little (Patroni promotes it by itself if the primary is lost)."
  value       = "postgres://majid:PASSWORD@${local.timescale_host}:5433/majid?sslmode=verify-full"
}

output "clickhouse_url" {
  description = "external.clickhouseUrl (both replicas behind the load balancer); the password is the stores secret's clickhouse_password (CLICKHOUSE_PASSWORD)."
  value       = "https://${local.clickhouse_host}:8443"
}

output "stores_secret_arn" {
  description = "Secrets Manager secret with the store passwords (copy them into the Vault path)."
  value       = aws_secretsmanager_secret.stores.arn
}

output "store_ca_cert" {
  description = "The stores' CA certificate: external.storeCaCert, which services trust through NODE_EXTRA_CA_CERTS."
  value       = tls_self_signed_cert.store_ca.cert_pem
}

output "archive_s3_url" {
  description = "archive.s3Url in the chart: the bucket as ClickHouse reaches it (its instance role signs)."
  value       = "https://${aws_s3_bucket.archive.bucket_regional_domain_name}"
}

output "vault_kms_key_id" {
  description = "The KMS key Vault unseals with."
  value       = aws_kms_key.vault.key_id
}

# For deploy/terraform/regions, which links the regions' networks.
output "region" {
  value = var.region
}

output "vpc_id" {
  value = aws_vpc.this.id
}

output "vpc_cidr" {
  value = var.vpc_cidr
}

output "private_route_table_id" {
  value = aws_route_table.private.id
}

output "internal_zone_id" {
  value = aws_route53_zone.internal.zone_id
}

output "emqx_admin_secret" {
  description = "The MQTT broker's REST API secret for the key majid-bridge: MQTT_ADMIN_SECRET in the Vault path (MQTT_ADMIN_KEY=majid-bridge)."
  value       = random_password.emqx_admin.result
  sensitive   = true
}

output "mqtt_devices_hostname" {
  description = "The MQTT device listener's load balancer (8883), for the public MQTT name's record (deploy/terraform/regions mqtt_public_dns); null without mqtt_device_tls."
  value       = try(data.kubernetes_service_v1.emqx_devices[0].status[0].load_balancer[0].ingress[0].hostname, null)
}
