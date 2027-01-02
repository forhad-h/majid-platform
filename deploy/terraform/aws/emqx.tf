# This region's MQTT broker (ADR 0006, update of 2027-01-02): a three-node EMQX
# cluster in the data namespace (deploy/helm/emqx), which the services reach at
# mqtt://emqx.data.svc:1883 (the prod overlay's external.mqttUrl) and the MQTT
# bridge's revocation watch at http://emqx.data.svc:18083. With mqtt_device_tls
# set, vehicles connect to its device listener (8883, a certificate from the device
# CA) through an internet-facing NLB that passes TLS through to EMQX, the same
# kind of load balancer as the gateway's; its hostname is mqtt_devices_hostname.
locals {
  emqx_admin_key = "majid-bridge"
  emqx_devices   = nonsensitive(var.mqtt_device_tls != null)
}

# The REST API key the bridge disconnects revoked devices with (also put it in
# Vault: see the emqx_admin_secret output), the nodes' cluster secret and the
# dashboard's admin password.
resource "random_password" "emqx_admin" {
  length  = 40
  special = false
}

resource "random_password" "emqx_cookie" {
  length  = 48
  special = false
}

resource "random_password" "emqx_dashboard" {
  length  = 32
  special = false
}

resource "kubernetes_secret" "emqx" {
  metadata {
    name      = "emqx-secrets"
    namespace = kubernetes_namespace.data.metadata[0].name
  }
  data = {
    EMQX_API_KEYS           = "${local.emqx_admin_key}:${random_password.emqx_admin.result}:administrator"
    EMQX_NODE_COOKIE        = random_password.emqx_cookie.result
    EMQX_DASHBOARD_PASSWORD = random_password.emqx_dashboard.result
  }
}

# The device listener's certificates: the device CA, and the broker's certificate
# and key for the public MQTT name (the key is in the Terraform state, so keep the
# state encrypted and access to it narrow).
resource "kubernetes_secret" "emqx_device_tls" {
  count = local.emqx_devices ? 1 : 0
  metadata {
    name      = "emqx-device-tls"
    namespace = kubernetes_namespace.data.metadata[0].name
  }
  data = {
    "ca.crt"  = var.mqtt_device_tls.ca_cert
    "tls.crt" = var.mqtt_device_tls.cert
    "tls.key" = var.mqtt_device_tls.key
  }
}

resource "helm_release" "emqx" {
  name      = "emqx"
  namespace = kubernetes_namespace.data.metadata[0].name
  chart     = "${path.module}/../../helm/emqx"
  wait      = true
  timeout   = 900

  values = [yamlencode({
    replicas   = 3
    storage    = { size = var.emqx_storage, storageClass = kubernetes_storage_class.gp3.metadata[0].name }
    secretName = kubernetes_secret.emqx.metadata[0].name
    auth       = { url = "http://majid-mqtt-bridge.${kubernetes_namespace.majid.metadata[0].name}.svc:8096/mqtt" }
    deviceListener = {
      enabled    = local.emqx_devices
      certSecret = local.emqx_devices ? kubernetes_secret.emqx_device_tls[0].metadata[0].name : ""
      service = {
        type = "LoadBalancer"
        # The AWS Load Balancer Controller's NLB, as for the gateway: internet
        # facing, pod IPs as targets, TLS passed through to EMQX, which checks the
        # device's certificate. The health check opens a TCP connection on 8883.
        annotations = {
          "service.beta.kubernetes.io/aws-load-balancer-type"                 = "external"
          "service.beta.kubernetes.io/aws-load-balancer-scheme"               = "internet-facing"
          "service.beta.kubernetes.io/aws-load-balancer-nlb-target-type"      = "ip"
          "service.beta.kubernetes.io/aws-load-balancer-healthcheck-protocol" = "TCP"
          "service.beta.kubernetes.io/aws-load-balancer-healthcheck-port"     = "traffic-port"
        }
      }
    }
    networkPolicy = {
      enabled          = true
      clientNamespaces = [kubernetes_namespace.majid.metadata[0].name]
    }
  })]
}

data "kubernetes_service_v1" "emqx_devices" {
  count = local.emqx_devices ? 1 : 0
  metadata {
    name      = "emqx-devices"
    namespace = kubernetes_namespace.data.metadata[0].name
  }
  depends_on = [helm_release.emqx]
}
