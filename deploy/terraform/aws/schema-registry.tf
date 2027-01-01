# This region's schema registry (ADR 0016, update of 2027-01-02): Redpanda's, on
# three Redpanda nodes of its own in the data namespace (deploy/helm/schema-registry),
# which the services reach at http://schema-registry.data.svc:8081 (the prod
# overlay's external.schemaRegistryUrl) and the other regions through the majid
# chart's crossRegionRegistry load balancer.
resource "kubernetes_namespace" "data" {
  metadata {
    name = "data"
  }
}

resource "helm_release" "schema_registry" {
  name      = "schema-registry"
  namespace = kubernetes_namespace.data.metadata[0].name
  chart     = "${path.module}/../../helm/schema-registry"
  wait      = true
  timeout   = 900

  values = [yamlencode({
    replicas = 3
    storage  = { size = var.schema_registry_storage, storageClass = kubernetes_storage_class.gp3.metadata[0].name }
    networkPolicy = {
      enabled          = true
      clientNamespaces = [kubernetes_namespace.majid.metadata[0].name]
    }
  })]
}
