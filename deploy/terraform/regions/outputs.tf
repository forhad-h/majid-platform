output "region_names" {
  description = "region.all in every region's chart values, in the agreed order."
  value       = local.names
}

output "mirror_sources" {
  description = "This region's MirrorMaker 2 sources: the other regions' Kafka bootstrap brokers (region.mirror in the chart)."
  value       = { for r in local.net : r.name => r.msk_bootstrap_brokers if r.name != var.this_region }
}

output "peering_connection_ids" {
  description = "This region's links, by the other region's name."
  value = merge(
    { for k, c in aws_vpc_peering_connection.to_earlier : k => c.id },
    { for k, a in aws_vpc_peering_connection_accepter.from_later : k => a.id },
  )
}

# What this region asks for, to check in tests.
output "requests" {
  value = { for k, c in aws_vpc_peering_connection.to_earlier : k => { vpc_id = c.vpc_id, peer_vpc_id = c.peer_vpc_id, peer_region = c.peer_region } }
}

output "routes" {
  value = merge(
    { for k, r in aws_route.to_earlier : k => "${r.route_table_id} ${r.destination_cidr_block}" },
    { for k, r in aws_route.to_later : k => "${r.route_table_id} ${r.destination_cidr_block}" },
  )
}

output "zone_associations" {
  value = { for k, z in aws_route53_zone_association.zone : k => "${z.zone_id} ${z.vpc_id}" }
}

output "gateway_dns" {
  description = "This region's answer for the gateway's public name, with its health check (null without public_dns)."
  value = var.public_dns == null ? null : {
    name            = aws_route53_record.gateway[0].name
    answers_with    = aws_route53_record.gateway[0].records
    latency_region  = local.me.region
    health_check_on = "http://${aws_route53_health_check.gateway[0].fqdn}:${aws_route53_health_check.gateway[0].port}${aws_route53_health_check.gateway[0].resource_path}"
  }
}

output "mqtt_dns" {
  description = "This region's answer for the MQTT broker's public name, with its health check (null without mqtt_public_dns)."
  value = var.mqtt_public_dns == null ? null : {
    name            = aws_route53_record.mqtt[0].name
    answers_with    = aws_route53_record.mqtt[0].records
    latency_region  = local.me.region
    health_check_on = "tcp://${aws_route53_health_check.mqtt[0].fqdn}:${aws_route53_health_check.mqtt[0].port}"
  }
}
