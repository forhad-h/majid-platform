# One pair of regions: their VPCs peered, routes both ways, and each one's private
# zone associated with the other's VPC, so names like timescale.<env>.internal and
# the schema registry's resolve across the link.
terraform {
  required_providers {
    aws = {
      source                = "hashicorp/aws"
      configuration_aliases = [aws.requester, aws.accepter]
    }
  }
}

variable "name" {
  type = string
}

variable "requester" {
  description = "The region that asks for the peering (earlier in the order)."
  type = object({
    name                   = string
    region                 = string
    vpc_id                 = string
    vpc_cidr               = string
    private_route_table_id = string
    internal_zone_id       = string
  })
}

variable "accepter" {
  description = "The region that accepts it."
  type = object({
    name                   = string
    region                 = string
    vpc_id                 = string
    vpc_cidr               = string
    private_route_table_id = string
    internal_zone_id       = string
  })
}

resource "aws_vpc_peering_connection" "this" {
  provider    = aws.requester
  vpc_id      = var.requester.vpc_id
  peer_vpc_id = var.accepter.vpc_id
  peer_region = var.accepter.region
  auto_accept = false
  tags        = { Name = "${var.name}-${var.requester.name}-${var.accepter.name}" }

}

resource "aws_vpc_peering_connection_accepter" "this" {
  provider                  = aws.accepter
  vpc_peering_connection_id = aws_vpc_peering_connection.this.id
  auto_accept               = true
  tags                      = { Name = "${var.name}-${var.requester.name}-${var.accepter.name}" }
}

resource "aws_route" "requester_to_accepter" {
  provider                  = aws.requester
  route_table_id            = var.requester.private_route_table_id
  destination_cidr_block    = var.accepter.vpc_cidr
  vpc_peering_connection_id = aws_vpc_peering_connection_accepter.this.id
}

resource "aws_route" "accepter_to_requester" {
  provider                  = aws.accepter
  route_table_id            = var.accepter.private_route_table_id
  destination_cidr_block    = var.requester.vpc_cidr
  vpc_peering_connection_id = aws_vpc_peering_connection_accepter.this.id
}

# Route 53 is global; vpc_region says where the VPC is.
resource "aws_route53_zone_association" "requester_zone" {
  provider   = aws.requester
  zone_id    = var.requester.internal_zone_id
  vpc_id     = var.accepter.vpc_id
  vpc_region = var.accepter.region
}

resource "aws_route53_zone_association" "accepter_zone" {
  provider   = aws.accepter
  zone_id    = var.accepter.internal_zone_id
  vpc_id     = var.requester.vpc_id
  vpc_region = var.requester.region
}

output "peering_connection_id" {
  value = aws_vpc_peering_connection.this.id
}

# What the pair asks for, to check in tests.
output "requester_peer" {
  value = { vpc_id = aws_vpc_peering_connection.this.vpc_id, peer_vpc_id = aws_vpc_peering_connection.this.peer_vpc_id, peer_region = aws_vpc_peering_connection.this.peer_region }
}

output "routes" {
  value = {
    (aws_route.requester_to_accepter.route_table_id) = aws_route.requester_to_accepter.destination_cidr_block
    (aws_route.accepter_to_requester.route_table_id) = aws_route.accepter_to_requester.destination_cidr_block
  }
}

output "zone_associations" {
  value = {
    (aws_route53_zone_association.requester_zone.zone_id) = aws_route53_zone_association.requester_zone.vpc_id
    (aws_route53_zone_association.accepter_zone.zone_id)  = aws_route53_zone_association.accepter_zone.vpc_id
  }
}
