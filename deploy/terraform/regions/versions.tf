terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
  # One state per region's links, apart from the regions' (e.g. key
  # majid/prod/regions-us.tfstate).
  backend "s3" {}
}

# This region's provider only: the stack is applied once per region (this_region),
# so any number of regions needs no provider per region here.
provider "aws" {
  region = [for r in var.regions : r.region if r.name == var.this_region][0]
  default_tags {
    tags = { Project = "majid", Environment = var.environment, ManagedBy = "terraform" }
  }
}
