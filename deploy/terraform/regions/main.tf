# Links the regional stacks that deploy/terraform/aws makes, one state each: every
# pair of VPCs is peered, with routes both ways, and each region's private zone
# (<environment>.internal) answers in the other regions' VPCs. Across the links run
# MirrorMaker 2 (each region pulls the others' telemetry from their Kafka) and the
# state mirror and schema registrations (each region's schema registry). The
# regions' own security groups let the other regions' address ranges in
# (peer_cidrs in deploy/terraform/aws).
#
# Any number of regions. This stack is applied once per region (this_region), with
# that region's provider only and its own state, after the regions themselves and
# in reverse order: the last region first. Each region asks every earlier region
# to peer and accepts the requests of every later one, which by then exist. Each
# side adds its own route (a route to a request not yet accepted waits, inactive,
# until it is) and shares its own private zone with every other VPC (Route 53 is
# global). A new region: apply its stack, then its links, then every earlier
# region's links again.

data "terraform_remote_state" "region" {
  for_each = { for r in var.regions : r.name => r }
  backend  = "s3"
  config   = each.value.state
}

locals {
  names = [for r in var.regions : r.name]
  # Each region's network, from its state, in the agreed order.
  net = [
    for r in var.regions : {
      name                   = r.name
      region                 = data.terraform_remote_state.region[r.name].outputs.region
      vpc_id                 = data.terraform_remote_state.region[r.name].outputs.vpc_id
      vpc_cidr               = data.terraform_remote_state.region[r.name].outputs.vpc_cidr
      private_route_table_id = data.terraform_remote_state.region[r.name].outputs.private_route_table_id
      internal_zone_id       = data.terraform_remote_state.region[r.name].outputs.internal_zone_id
      msk_bootstrap_brokers  = data.terraform_remote_state.region[r.name].outputs.msk_bootstrap_brokers
    }
  ]
  me_index = index(local.names, var.this_region)
  me       = local.net[local.me_index]
  # This region asks the earlier regions and accepts the later ones.
  earlier = { for i, r in local.net : r.name => r if i < local.me_index }
  later   = { for i, r in local.net : r.name => r if i > local.me_index }
  others  = merge(local.earlier, local.later)
  # A link is named after its two regions in the agreed order.
  link_name = { for i, r in local.net : r.name => (i < local.me_index ? "majid-${var.environment}-${r.name}-${local.me.name}" : "majid-${var.environment}-${local.me.name}-${r.name}") if i != local.me_index }
}

# Peered VPCs can't overlap. Two ranges overlap when their addresses agree on the
# bits of the shorter prefix.
locals {
  ranges = [
    for r in local.net : {
      name   = r.name
      prefix = tonumber(split("/", r.vpc_cidr)[1])
      ip     = [for o in split(".", split("/", r.vpc_cidr)[0]) : tonumber(o)]
    }
  ]
  ip_number = [for r in local.ranges : ((r.ip[0] * 256 + r.ip[1]) * 256 + r.ip[2]) * 256 + r.ip[3]]
  pairs     = [for p in setproduct(range(length(local.net)), range(length(local.net))) : p if p[0] < p[1]]
  overlapping = [
    for pair in local.pairs : "${local.ranges[pair[0]].name} and ${local.ranges[pair[1]].name}"
    if floor(local.ip_number[pair[0]] / pow(2, 32 - min(local.ranges[pair[0]].prefix, local.ranges[pair[1]].prefix))) ==
    floor(local.ip_number[pair[1]] / pow(2, 32 - min(local.ranges[pair[0]].prefix, local.ranges[pair[1]].prefix)))
  ]
}

resource "terraform_data" "address_ranges" {
  input = [for r in local.net : r.vpc_cidr]
  lifecycle {
    precondition {
      condition     = length(local.overlapping) == 0
      error_message = "Overlapping VPC ranges: ${join(", ", local.overlapping)}. Give each region its own vpc_cidr in deploy/terraform/aws."
    }
  }
}

# Asking every earlier region.
resource "aws_vpc_peering_connection" "to_earlier" {
  for_each    = local.earlier
  vpc_id      = local.me.vpc_id
  peer_vpc_id = each.value.vpc_id
  peer_region = each.value.region
  auto_accept = false
  tags        = { Name = local.link_name[each.key] }
  depends_on  = [terraform_data.address_ranges]
}

resource "aws_route" "to_earlier" {
  for_each                  = local.earlier
  route_table_id            = local.me.private_route_table_id
  destination_cidr_block    = each.value.vpc_cidr
  vpc_peering_connection_id = aws_vpc_peering_connection.to_earlier[each.key].id
}

# Accepting every later region's request, made when its links were applied.
data "aws_vpc_peering_connections" "from_later" {
  for_each = local.later
  filter {
    name   = "requester-vpc-info.vpc-id"
    values = [each.value.vpc_id]
  }
  filter {
    name   = "accepter-vpc-info.vpc-id"
    values = [local.me.vpc_id]
  }
  filter {
    name   = "status-code"
    values = ["pending-acceptance", "active"]
  }
}

resource "terraform_data" "requests_from_later" {
  input = { for k, d in data.aws_vpc_peering_connections.from_later : k => d.ids }
  lifecycle {
    precondition {
      condition     = alltrue([for d in data.aws_vpc_peering_connections.from_later : length(d.ids) == 1])
      error_message = "No peering request (or more than one) from ${join(", ", [for k, d in data.aws_vpc_peering_connections.from_later : k if length(d.ids) != 1])} to ${var.this_region}. Apply the links last region first: ${join(", ", reverse(local.names))}."
    }
  }
}

resource "aws_vpc_peering_connection_accepter" "from_later" {
  for_each                  = local.later
  vpc_peering_connection_id = one(data.aws_vpc_peering_connections.from_later[each.key].ids)
  auto_accept               = true
  tags                      = { Name = local.link_name[each.key] }
  depends_on                = [terraform_data.requests_from_later]
}

resource "aws_route" "to_later" {
  for_each                  = local.later
  route_table_id            = local.me.private_route_table_id
  destination_cidr_block    = each.value.vpc_cidr
  vpc_peering_connection_id = aws_vpc_peering_connection_accepter.from_later[each.key].id
}

# This region's private names answer in every other region's VPC.
resource "aws_route53_zone_association" "zone" {
  for_each   = local.others
  zone_id    = local.me.internal_zone_id
  vpc_id     = each.value.vpc_id
  vpc_region = each.value.region
}
