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
