# Links the regional stacks that deploy/terraform/aws makes, one state each: every
# pair of VPCs is peered, with routes both ways, and each region's private zone
# (<environment>.internal) answers in the other regions' VPCs. Across the links run
# MirrorMaker 2 (each region pulls the others' telemetry from their Kafka) and the
# state mirror and schema registrations (each region's schema registry). The
# regions' own security groups let the other regions' address ranges in
# (peer_cidrs in deploy/terraform/aws). Apply the regions first, then this.

data "terraform_remote_state" "region" {
  for_each = { for i, r in var.regions : tostring(i) => r }
  backend  = "s3"
  config   = each.value.state
}

locals {
  # Each region's network, from its state.
  net = [
    for i, r in var.regions : {
      name                   = r.name
      region                 = data.terraform_remote_state.region[tostring(i)].outputs.region
      vpc_id                 = data.terraform_remote_state.region[tostring(i)].outputs.vpc_id
      vpc_cidr               = data.terraform_remote_state.region[tostring(i)].outputs.vpc_cidr
      private_route_table_id = data.terraform_remote_state.region[tostring(i)].outputs.private_route_table_id
      internal_zone_id       = data.terraform_remote_state.region[tostring(i)].outputs.internal_zone_id
      msk_bootstrap_brokers  = data.terraform_remote_state.region[tostring(i)].outputs.msk_bootstrap_brokers
    }
  ]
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
  overlapping = [
    for pair in [[0, 1], [0, 2], [1, 2]] : "${local.ranges[pair[0]].name} and ${local.ranges[pair[1]].name}"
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

module "first_second" {
  source    = "./peering"
  providers = { aws.requester = aws.first, aws.accepter = aws.second }
  name      = "majid-${var.environment}"
  requester = local.net[0]
  accepter  = local.net[1]
}

module "first_third" {
  source    = "./peering"
  providers = { aws.requester = aws.first, aws.accepter = aws.third }
  name      = "majid-${var.environment}"
  requester = local.net[0]
  accepter  = local.net[2]
}

module "second_third" {
  source    = "./peering"
  providers = { aws.requester = aws.second, aws.accepter = aws.third }
  name      = "majid-${var.environment}"
  requester = local.net[1]
  accepter  = local.net[2]
}
