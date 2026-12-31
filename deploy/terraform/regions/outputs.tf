output "region_names" {
  description = "region.all in every region's chart values, in the agreed order."
  value       = [for r in var.regions : r.name]
}

output "mirror_sources" {
  description = "For each region, the other regions' Kafka bootstrap brokers: the source clusters of its MirrorMaker 2 (region.mirror in the chart)."
  value = {
    for r in local.net : r.name => { for o in local.net : o.name => o.msk_bootstrap_brokers if o.name != r.name }
  }
}

output "peering_connection_ids" {
  value = {
    "${local.net[0].name}-${local.net[1].name}" = module.first_second.peering_connection_id
    "${local.net[0].name}-${local.net[2].name}" = module.first_third.peering_connection_id
    "${local.net[1].name}-${local.net[2].name}" = module.second_third.peering_connection_id
  }
}
