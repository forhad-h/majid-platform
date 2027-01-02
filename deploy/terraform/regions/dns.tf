# The gateway's public name, answered by the nearest region whose gateway can
# publish (public_dns), for devices that can't switch regions themselves (those
# with EDGE_GATEWAY_URLS switch on their own). Each region's apply makes its own
# record, a latency record named after the region, and a Route 53 health check on
# its gateway's plain health port (/readyz: 503 while the gateway can't reach
# Kafka). A region whose check fails drops out of the answers within about 30 s
# (three failed checks, 10 s apart) plus the record's TTL; it comes back by itself
# once healthy. With every region failing, Route 53 answers with all of them.
locals {
  dns = var.public_dns
}

resource "aws_route53_health_check" "gateway" {
  count             = local.dns == null ? 0 : 1
  fqdn              = local.dns.endpoints[var.this_region]
  port              = local.dns.health_port
  type              = "HTTP"
  resource_path     = "/readyz"
  request_interval  = 10
  failure_threshold = 3
  tags              = { Name = "majid-${var.environment}-gateway-${var.this_region}" }
}

resource "aws_route53_record" "gateway" {
  count           = local.dns == null ? 0 : 1
  zone_id         = local.dns.zone_id
  name            = local.dns.name
  type            = "CNAME"
  ttl             = 30
  records         = [local.dns.endpoints[var.this_region]]
  set_identifier  = var.this_region
  health_check_id = aws_route53_health_check.gateway[0].id
  latency_routing_policy {
    region = local.me.region
  }
}

# The MQTT broker's public name (mqtt_public_dns), the same way: a latency record
# per region for its device listener's load balancer (deploy/terraform/aws's
# mqtt_devices_hostname), and a TCP health check on 8883: a region drops out of the
# answers while its broker's load balancer takes no connections.
resource "aws_route53_health_check" "mqtt" {
  count             = var.mqtt_public_dns == null ? 0 : 1
  fqdn              = var.mqtt_public_dns.endpoints[var.this_region]
  port              = 8883
  type              = "TCP"
  request_interval  = 10
  failure_threshold = 3
  tags              = { Name = "majid-${var.environment}-mqtt-${var.this_region}" }
}

resource "aws_route53_record" "mqtt" {
  count           = var.mqtt_public_dns == null ? 0 : 1
  zone_id         = var.mqtt_public_dns.zone_id
  name            = var.mqtt_public_dns.name
  type            = "CNAME"
  ttl             = 30
  records         = [var.mqtt_public_dns.endpoints[var.this_region]]
  set_identifier  = var.this_region
  health_check_id = aws_route53_health_check.mqtt[0].id
  latency_routing_policy {
    region = local.me.region
  }
}
