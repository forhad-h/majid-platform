variable "environment" {
  description = "Environment name (prod), for tags and resource names."
  type        = string
}

variable "regions" {
  description = <<-EOT
    Every region, in the agreed order (the first registers new schemas while it
    answers; ADR 0016). Each was applied from deploy/terraform/aws with its own
    state: name is its region.name in the chart (eu), region its AWS region, and
    state where its state is kept (the S3 backend's bucket, key and region).
  EOT
  type = list(object({
    name   = string
    region = string
    state  = object({ bucket = string, key = string, region = string })
  }))

  validation {
    condition     = length(var.regions) >= 2
    error_message = "Two regions or more."
  }
  validation {
    condition     = length(distinct([for r in var.regions : r.name])) == length(var.regions) && length(distinct([for r in var.regions : r.region])) == length(var.regions)
    error_message = "Each region needs its own name and its own AWS region."
  }
}

variable "this_region" {
  description = "The region whose links this apply makes (a name from regions), with its own state: e.g. -var this_region=us and backend key majid/prod/regions-us.tfstate."
  type        = string

  validation {
    condition     = contains([for r in var.regions : r.name], var.this_region)
    error_message = "this_region must be one of the regions' names."
  }
}
