variable "environment" {
  description = "Environment name: the services read secret/majid/<environment> (the chart's secrets.vault.path)."
  type        = string
}

variable "namespace" {
  description = "Namespace of the release whose pods may sign in."
  type        = string
  default     = "majid"
}

variable "service_accounts" {
  description = "Service accounts of those pods (the chart's pods run as default)."
  type        = list(string)
  default     = ["default"]
}
