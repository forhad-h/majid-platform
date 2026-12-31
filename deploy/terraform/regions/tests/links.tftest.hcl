# Plans the links between three regions without AWS (terraform test, mocked
# providers): every pair peered, routes both ways, zones shared, and overlapping
# address ranges refused.

mock_provider "aws" {
  alias = "first"
}
mock_provider "aws" {
  alias = "second"
}
mock_provider "aws" {
  alias = "third"
}

variables {
  environment = "prod"
  regions = [
    { name = "eu", region = "eu-central-1", state = { bucket = "majid-tf", key = "prod/eu.tfstate", region = "eu-central-1" } },
    { name = "us", region = "us-east-1", state = { bucket = "majid-tf", key = "prod/us.tfstate", region = "eu-central-1" } },
    { name = "ap", region = "ap-southeast-1", state = { bucket = "majid-tf", key = "prod/ap.tfstate", region = "eu-central-1" } },
  ]
}

override_data {
  target = data.terraform_remote_state.region["0"]
  values = {
    outputs = {
      region           = "eu-central-1", vpc_id = "vpc-eu", vpc_cidr = "10.41.0.0/16", private_route_table_id = "rtb-eu",
      internal_zone_id = "Z-EU", msk_bootstrap_brokers = "b-1.eu:9094"
    }
  }
}
override_data {
  target = data.terraform_remote_state.region["1"]
  values = {
    outputs = {
      region           = "us-east-1", vpc_id = "vpc-us", vpc_cidr = "10.42.0.0/16", private_route_table_id = "rtb-us",
      internal_zone_id = "Z-US", msk_bootstrap_brokers = "b-1.us:9094"
    }
  }
}
override_data {
  target = data.terraform_remote_state.region["2"]
  values = {
    outputs = {
      region           = "ap-southeast-1", vpc_id = "vpc-ap", vpc_cidr = "10.43.0.0/16", private_route_table_id = "rtb-ap",
      internal_zone_id = "Z-AP", msk_bootstrap_brokers = "b-1.ap:9094"
    }
  }
}

run "every_pair_linked" {
  command = plan

  assert {
    condition     = module.first_third.requester_peer == { vpc_id = "vpc-eu", peer_vpc_id = "vpc-ap", peer_region = "ap-southeast-1" }
    error_message = "eu should ask ap to peer"
  }
  assert {
    condition     = module.second_third.routes == { "rtb-us" = "10.43.0.0/16", "rtb-ap" = "10.42.0.0/16" }
    error_message = "us and ap should route to each other's range"
  }
  assert {
    condition     = module.first_second.zone_associations == { "Z-EU" = "vpc-us", "Z-US" = "vpc-eu" }
    error_message = "eu and us should resolve each other's private names"
  }
  assert {
    condition     = output.mirror_sources == { eu = { us = "b-1.us:9094", ap = "b-1.ap:9094" }, us = { eu = "b-1.eu:9094", ap = "b-1.ap:9094" }, ap = { eu = "b-1.eu:9094", us = "b-1.us:9094" } }
    error_message = "each region's MirrorMaker 2 should pull from the two others"
  }
  assert {
    condition     = output.region_names == ["eu", "us", "ap"]
    error_message = "the order is the regions variable's"
  }
}

run "overlapping_ranges_refused" {
  command = plan

  override_data {
    target = data.terraform_remote_state.region["2"]
    values = {
      outputs = {
        region           = "ap-southeast-1", vpc_id = "vpc-ap", vpc_cidr = "10.42.128.0/17", private_route_table_id = "rtb-ap",
        internal_zone_id = "Z-AP", msk_bootstrap_brokers = "b-1.ap:9094"
      }
    }
  }
  expect_failures = [terraform_data.address_ranges]
}
