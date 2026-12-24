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
