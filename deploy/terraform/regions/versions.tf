terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
  # Its own state, apart from the regions' (e.g. key majid/prod/regions.tfstate).
  backend "s3" {}
}

# One provider per region, in the agreed order (ADR 0016): three regions, as the
# platform runs them. A fourth region adds a provider here and its pairs in main.tf.
provider "aws" {
  alias  = "first"
  region = var.regions[0].region
  default_tags {
    tags = { Project = "majid", Environment = var.environment, ManagedBy = "terraform" }
  }
}

provider "aws" {
  alias  = "second"
  region = var.regions[1].region
  default_tags {
    tags = { Project = "majid", Environment = var.environment, ManagedBy = "terraform" }
  }
}

provider "aws" {
  alias  = "third"
  region = var.regions[2].region
  default_tags {
    tags = { Project = "majid", Environment = var.environment, ManagedBy = "terraform" }
  }
}
