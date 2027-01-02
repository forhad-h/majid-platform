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

variable "public_dns" {
  description = <<-EOT
    The gateway's public name across regions (dns.tf), or null for none. zone_id
    is the public hosted zone, name the gateway's name in it (ingest.example.com),
    health_port the gateway's plain health port (the chart's
    services.ingest-gateway.healthPort, on the same load balancer as the devices'
    port), and endpoints each region's gateway load balancer hostname, by region
    name. The same value in every region's apply.
  EOT
  type = object({
    zone_id     = string
    name        = string
    health_port = number
    endpoints   = map(string)
  })
  default = null

  validation {
    condition     = var.public_dns == null || alltrue([for r in var.regions : contains(keys(try(var.public_dns.endpoints, {})), r.name)])
    error_message = "public_dns.endpoints needs every region's gateway load balancer hostname."
  }
}

variable "mqtt_public_dns" {
  description = <<-EOT
    The MQTT broker's public name across regions (dns.tf), or null for none. zone_id
    is the public hosted zone, name the broker's name in it (mqtt.example.com), and
    endpoints each region's device listener load balancer hostname (deploy/terraform/aws's
    mqtt_devices_hostname), by region name. The same value in every region's apply.
  EOT
  type = object({
    zone_id   = string
    name      = string
    endpoints = map(string)
  })
  default = null

  validation {
    condition     = var.mqtt_public_dns == null || alltrue([for r in var.regions : contains(keys(try(var.mqtt_public_dns.endpoints, {})), r.name)])
    error_message = "mqtt_public_dns.endpoints needs every region's MQTT device listener load balancer hostname."
  }
}
