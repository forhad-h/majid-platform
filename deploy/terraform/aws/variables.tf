variable "region" {
  description = "AWS region."
  type        = string
  default     = "eu-central-1"
}

variable "environment" {
  description = "Environment name, used in resource names (staging, prod)."
  type        = string
}

variable "vpc_cidr" {
  description = "VPC address range; split into three public and three private subnets."
  type        = string
  default     = "10.40.0.0/16"
}

variable "peer_cidrs" {
  description = "VPC address ranges of the other regions, with several regions (deploy/terraform/regions links the VPCs). Kafka and the schema registry accept connections from them, for MirrorMaker 2 and the state mirror. Empty with one region."
  type        = list(string)
  default     = []
}

variable "kubernetes_version" {
  description = "EKS control plane version."
  type        = string
  default     = "1.34"
}

variable "node_instance_types" {
  description = "Instance types for the EKS node group."
  type        = list(string)
  default     = ["m7i.xlarge"]
}

variable "node_count" {
  description = "Desired, minimum and maximum nodes."
  type        = object({ desired = number, min = number, max = number })
  default     = { desired = 3, min = 3, max = 9 }
}

variable "kafka_version" {
  description = "MSK Kafka version (transactions are needed by the outbox relay)."
  type        = string
  default     = "3.8.x"
}

variable "kafka_broker_instance_type" {
  description = "MSK broker instance type; three brokers, one per availability zone."
  type        = string
  default     = "kafka.m7g.large"
}

variable "kafka_volume_gb" {
  description = "EBS storage per broker."
  type        = number
  default     = 500
}

variable "redis_node_type" {
  description = "ElastiCache node type for the position cache, idempotency keys and rate limits."
  type        = string
  default     = "cache.r7g.large"
}

variable "timescale_instance_type" {
  description = "EC2 instance type for TimescaleDB (memory-optimized: hypertables and PostGIS indexes)."
  type        = string
  default     = "r7i.xlarge"
}

variable "timescale_volume_gb" {
  description = "Data volume for TimescaleDB (raw telemetry is kept 30 days, see ADR 0008)."
  type        = number
  default     = 500
}

variable "timescale_postgres_major" {
  description = "PostgreSQL major version for TimescaleDB, as in the dev stack."
  type        = number
  default     = 16
}

variable "clickhouse_instance_type" {
  description = "EC2 instance type for ClickHouse."
  type        = string
  default     = "r7i.xlarge"
}

variable "clickhouse_volume_gb" {
  description = "Data volume for ClickHouse (raw fixes and the rollups)."
  type        = number
  default     = 500
}

variable "witness_instance_type" {
  description = "EC2 instance type for witness-3, the third voter of etcd and of ClickHouse Keeper (coordination data only)."
  type        = string
  default     = "t3.small"
}

variable "clickhouse_version" {
  description = "ClickHouse release line installed from its apt repository, as in the dev stack."
  type        = string
  default     = "24.8"
}

variable "store_snapshot_days" {
  description = "Daily snapshots of the store volumes to keep."
  type        = number
  default     = 7
}

variable "archive_infrequent_after_days" {
  description = "Archive files move to S3 Standard-IA after this many days."
  type        = number
  default     = 30
}

variable "archive_glacier_after_days" {
  description = "Archive files move to Glacier Instant Retrieval after this many days."
  type        = number
  default     = 180
}

variable "vault_chart_version" {
  description = "Version of the hashicorp/vault Helm chart."
  type        = string
  default     = "0.29.1"
}

variable "schema_registry_storage" {
  description = "Disk for each of the schema registry's three nodes (schemas are small; the log keeps every version)."
  type        = string
  default     = "10Gi"
}

variable "kyverno_chart_version" {
  description = "Kyverno's Helm chart (oci://ghcr.io/kyverno/charts/kyverno), which runs the image policy."
  type        = string
  default     = "3.9.2"
}

variable "signed_images" {
  description = "The images that must be signed by this repository's workflows to run (the prod overlay's)."
  type        = list(string)
  default     = ["ghcr.io/forhad-h/majid-services*", "ghcr.io/forhad-h/majid-web*"]
}

variable "image_policy_action" {
  description = "Enforce refuses pods with unsigned images; Audit only reports them (for a first rollout)."
  type        = string
  default     = "Enforce"

  validation {
    condition     = contains(["Enforce", "Audit"], var.image_policy_action)
    error_message = "image_policy_action is Enforce or Audit."
  }
}

variable "emqx_storage" {
  description = "Disk for each of the MQTT broker's three nodes (cluster membership and retained messages)."
  type        = string
  default     = "2Gi"
}

variable "mqtt_device_tls" {
  description = <<-EOT
    The MQTT device listener's certificates, or null to keep the broker inside the
    cluster (no device listener, no public load balancer). ca_cert is the device CA
    (PEM), cert and key the broker's certificate and key for the public MQTT name
    vehicles use (mqtt.example.com). The key ends up in the Terraform state.
  EOT
  type = object({
    ca_cert = string
    cert    = string
    key     = string
  })
  default   = null
  sensitive = true
}
