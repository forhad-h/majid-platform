# Plans the links of five regions without AWS (terraform test, mocked provider),
# from different regions' side: each region asks the earlier ones, accepts the
# later ones' requests, routes to every other range and shares its private zone
# with every other VPC. Overlapping ranges and a missing request are refused.

mock_provider "aws" {}

variables {
  environment = "prod"
  regions = [
    { name = "eu", region = "eu-central-1", state = { bucket = "majid-tf", key = "prod/eu.tfstate", region = "eu-central-1" } },
    { name = "us", region = "us-east-1", state = { bucket = "majid-tf", key = "prod/us.tfstate", region = "eu-central-1" } },
    { name = "ap", region = "ap-southeast-1", state = { bucket = "majid-tf", key = "prod/ap.tfstate", region = "eu-central-1" } },
    { name = "sa", region = "sa-east-1", state = { bucket = "majid-tf", key = "prod/sa.tfstate", region = "eu-central-1" } },
    { name = "me", region = "me-central-1", state = { bucket = "majid-tf", key = "prod/me.tfstate", region = "eu-central-1" } },
  ]
  this_region = "ap"
}

override_data {
  target = data.terraform_remote_state.region["eu"]
  values = {
    outputs = {
      region           = "eu-central-1", vpc_id = "vpc-eu", vpc_cidr = "10.41.0.0/16", private_route_table_id = "rtb-eu",
      internal_zone_id = "Z-EU", msk_bootstrap_brokers = "b-1.eu:9094"
    }
  }
}
override_data {
  target = data.terraform_remote_state.region["us"]
  values = {
    outputs = {
      region           = "us-east-1", vpc_id = "vpc-us", vpc_cidr = "10.42.0.0/16", private_route_table_id = "rtb-us",
      internal_zone_id = "Z-US", msk_bootstrap_brokers = "b-1.us:9094"
    }
  }
}
override_data {
  target = data.terraform_remote_state.region["ap"]
  values = {
    outputs = {
      region           = "ap-southeast-1", vpc_id = "vpc-ap", vpc_cidr = "10.43.0.0/16", private_route_table_id = "rtb-ap",
      internal_zone_id = "Z-AP", msk_bootstrap_brokers = "b-1.ap:9094"
    }
  }
}
override_data {
  target = data.terraform_remote_state.region["sa"]
  values = {
    outputs = {
      region           = "sa-east-1", vpc_id = "vpc-sa", vpc_cidr = "10.44.0.0/16", private_route_table_id = "rtb-sa",
      internal_zone_id = "Z-SA", msk_bootstrap_brokers = "b-1.sa:9094"
    }
  }
}
override_data {
  target = data.terraform_remote_state.region["me"]
  values = {
    outputs = {
      region           = "me-central-1", vpc_id = "vpc-me", vpc_cidr = "10.45.0.0/16", private_route_table_id = "rtb-me",
      internal_zone_id = "Z-ME", msk_bootstrap_brokers = "b-1.me:9094"
    }
  }
}
# ap's view: sa and me (later) asked when their links were applied.
override_data {
  target = data.aws_vpc_peering_connections.from_later["sa"]
  values = { ids = ["pcx-ap-sa"] }
}
override_data {
  target = data.aws_vpc_peering_connections.from_later["me"]
  values = { ids = ["pcx-ap-me"] }
}

run "middle_region_asks_earlier_accepts_later" {
  command = plan

  assert {
    condition     = output.requests == { eu = { vpc_id = "vpc-ap", peer_vpc_id = "vpc-eu", peer_region = "eu-central-1" }, us = { vpc_id = "vpc-ap", peer_vpc_id = "vpc-us", peer_region = "us-east-1" } }
    error_message = "ap should ask eu and us, the earlier regions"
  }
  assert {
    condition     = { for k, a in aws_vpc_peering_connection_accepter.from_later : k => a.vpc_peering_connection_id } == { sa = "pcx-ap-sa", me = "pcx-ap-me" }
    error_message = "ap should accept sa's and me's requests"
  }
  assert {
    condition     = output.routes == { eu = "rtb-ap 10.41.0.0/16", us = "rtb-ap 10.42.0.0/16", sa = "rtb-ap 10.44.0.0/16", me = "rtb-ap 10.45.0.0/16" }
    error_message = "ap should route to every other region's range"
  }
  assert {
    condition     = output.zone_associations == { eu = "Z-AP vpc-eu", us = "Z-AP vpc-us", sa = "Z-AP vpc-sa", me = "Z-AP vpc-me" }
    error_message = "ap's private names should answer in every other VPC"
  }
  assert {
    condition     = aws_vpc_peering_connection.to_earlier["eu"].tags.Name == "majid-prod-eu-ap" && aws_vpc_peering_connection_accepter.from_later["me"].tags.Name == "majid-prod-ap-me"
    error_message = "links are named after their regions in the agreed order"
  }
  assert {
    condition     = output.mirror_sources == { eu = "b-1.eu:9094", us = "b-1.us:9094", sa = "b-1.sa:9094", me = "b-1.me:9094" }
    error_message = "ap's MirrorMaker 2 should pull from the four others"
  }
  assert {
    condition     = output.region_names == ["eu", "us", "ap", "sa", "me"]
    error_message = "the order is the regions variable's"
  }
}

run "last_region_applied_first_only_asks" {
  command = plan
  variables {
    this_region = "me"
  }

  assert {
    condition     = length(aws_vpc_peering_connection_accepter.from_later) == 0 && keys(output.requests) == ["ap", "eu", "sa", "us"]
    error_message = "me, applied first, should ask all four others and accept nothing"
  }
}

run "first_region_only_accepts" {
  command = plan
  variables {
    this_region = "eu"
  }
  override_data {
    target = data.aws_vpc_peering_connections.from_later["us"]
    values = { ids = ["pcx-eu-us"] }
  }
  override_data {
    target = data.aws_vpc_peering_connections.from_later["ap"]
    values = { ids = ["pcx-eu-ap"] }
  }
  override_data {
    target = data.aws_vpc_peering_connections.from_later["sa"]
    values = { ids = ["pcx-eu-sa"] }
  }
  override_data {
    target = data.aws_vpc_peering_connections.from_later["me"]
    values = { ids = ["pcx-eu-me"] }
  }

  assert {
    condition     = length(output.requests) == 0 && length(aws_vpc_peering_connection_accepter.from_later) == 4
    error_message = "eu, applied last, should accept all four requests and ask nothing"
  }
}

run "missing_request_refused" {
  command = plan
  override_data {
    target = data.aws_vpc_peering_connections.from_later["me"]
    values = { ids = [] }
  }
  expect_failures = [terraform_data.requests_from_later]
}

run "overlapping_ranges_refused" {
  command = plan
  override_data {
    target = data.terraform_remote_state.region["me"]
    values = {
      outputs = {
        region           = "me-central-1", vpc_id = "vpc-me", vpc_cidr = "10.41.128.0/17", private_route_table_id = "rtb-me",
        internal_zone_id = "Z-ME", msk_bootstrap_brokers = "b-1.me:9094"
      }
    }
  }
  expect_failures = [terraform_data.address_ranges]
}

run "no_public_name_by_default" {
  command = plan

  assert {
    condition     = length(aws_route53_record.gateway) == 0 && length(aws_route53_health_check.gateway) == 0 && output.gateway_dns == null
    error_message = "without public_dns there is no record or health check"
  }
  assert {
    condition     = length(aws_route53_record.mqtt) == 0 && length(aws_route53_health_check.mqtt) == 0 && output.mqtt_dns == null
    error_message = "without mqtt_public_dns there is no MQTT record or health check"
  }
}

run "public_name_answered_by_healthy_nearest_region" {
  command = plan
  variables {
    public_dns = {
      zone_id     = "ZPUBLIC"
      name        = "ingest.example.com"
      health_port = 9080
      endpoints = {
        eu = "gw-eu.elb.eu-central-1.amazonaws.com", us = "gw-us.elb.us-east-1.amazonaws.com", ap = "gw-ap.elb.ap-southeast-1.amazonaws.com",
        sa = "gw-sa.elb.sa-east-1.amazonaws.com", me = "gw-me.elb.me-central-1.amazonaws.com"
      }
    }
  }

  assert {
    condition     = aws_route53_record.gateway[0].set_identifier == "ap" && aws_route53_record.gateway[0].latency_routing_policy[0].region == "ap-southeast-1"
    error_message = "ap's record should be its own latency record for ap-southeast-1"
  }
  assert {
    condition     = aws_route53_record.gateway[0].records == toset(["gw-ap.elb.ap-southeast-1.amazonaws.com"]) && aws_route53_record.gateway[0].ttl == 30
    error_message = "ap's record should answer with ap's gateway, briefly cached"
  }
  assert {
    condition     = output.gateway_dns.health_check_on == "http://gw-ap.elb.ap-southeast-1.amazonaws.com:9080/readyz"
    error_message = "the health check should ask ap's gateway /readyz on the health port"
  }
  assert {
    condition     = aws_route53_health_check.gateway[0].failure_threshold == 3 && aws_route53_health_check.gateway[0].request_interval == 10
    error_message = "a region should drop out after three failed checks, 10 s apart"
  }
}

run "public_name_needs_every_region" {
  command = plan
  variables {
    public_dns = {
      zone_id     = "ZPUBLIC"
      name        = "ingest.example.com"
      health_port = 9080
      endpoints   = { eu = "gw-eu.example", ap = "gw-ap.example" }
    }
  }
  expect_failures = [var.public_dns]
}

run "mqtt_name_answered_by_nearest_region_with_a_broker" {
  command = plan
  variables {
    mqtt_public_dns = {
      zone_id = "ZPUBLIC"
      name    = "mqtt.example.com"
      endpoints = {
        eu = "mq-eu.elb.eu-central-1.amazonaws.com", us = "mq-us.elb.us-east-1.amazonaws.com", ap = "mq-ap.elb.ap-southeast-1.amazonaws.com",
        sa = "mq-sa.elb.sa-east-1.amazonaws.com", me = "mq-me.elb.me-central-1.amazonaws.com"
      }
    }
  }

  assert {
    condition     = aws_route53_record.mqtt[0].set_identifier == "ap" && aws_route53_record.mqtt[0].latency_routing_policy[0].region == "ap-southeast-1"
    error_message = "ap's MQTT record should be its own latency record for ap-southeast-1"
  }
  assert {
    condition     = aws_route53_record.mqtt[0].records == toset(["mq-ap.elb.ap-southeast-1.amazonaws.com"])
    error_message = "ap's MQTT record should answer with ap's device listener"
  }
  assert {
    condition     = output.mqtt_dns.health_check_on == "tcp://mq-ap.elb.ap-southeast-1.amazonaws.com:8883" && aws_route53_health_check.mqtt[0].type == "TCP"
    error_message = "the MQTT health check should open a TCP connection to ap's device listener on 8883"
  }
  assert {
    condition     = length(aws_route53_record.gateway) == 0
    error_message = "the MQTT name alone makes no gateway record"
  }
}

run "mqtt_name_needs_every_region" {
  command = plan
  variables {
    mqtt_public_dns = {
      zone_id   = "ZPUBLIC"
      name      = "mqtt.example.com"
      endpoints = { eu = "mq-eu.example" }
    }
  }
  expect_failures = [var.mqtt_public_dns]
}
