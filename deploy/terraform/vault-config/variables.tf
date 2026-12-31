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

variable "database_address" {
  description = "TimescaleDB for Vault-issued database users, as host:port/database?options (empty: the services use DATABASE_URL from the kv path). In AWS: the output timescale_vault_address of deploy/terraform/aws."
  type        = string
  default     = ""
}

variable "database_admin_username" {
  description = "The role Vault signs in as to create users (CREATEROLE, admin of majid): vault."
  type        = string
  default     = "vault"
}

variable "database_admin_password" {
  description = "That role's first password (the stores secret's timescale_vault_password). Vault rotates it at once."
  type        = string
  default     = ""
  sensitive   = true
}

variable "database_user_ttl" {
  description = "Seconds a database user's lease lasts before its agent renews it."
  type        = number
  default     = 3600
}

variable "database_user_max_ttl" {
  description = "Seconds a database user lives at most; before then each pod gets a new one and restarts with it."
  type        = number
  default     = 86400
}
