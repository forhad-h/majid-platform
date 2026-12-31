variable "environment" {
  description = "Environment name (prod), for tags and resource names."
  type        = string
}

variable "regions" {
  description = <<-EOT
    The three regions, in the agreed order (the first registers new schemas while it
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
    condition     = length(var.regions) == 3
    error_message = "Three regions, one per provider in versions.tf."
  }
  validation {
    condition     = length(distinct([for r in var.regions : r.name])) == length(var.regions) && length(distinct([for r in var.regions : r.region])) == length(var.regions)
    error_message = "Each region needs its own name and its own AWS region."
  }
}
