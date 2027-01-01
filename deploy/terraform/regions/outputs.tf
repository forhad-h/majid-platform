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
