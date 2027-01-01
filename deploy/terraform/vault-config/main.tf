# What Vault holds for Ibn Majid (ADR 0014, update of 2026-12-30), applied once
# Vault from deploy/terraform/aws is running and initialized:
#   - a kv-v2 mount at secret/, where secret/majid/<env> holds DATABASE_URL,
#     CLICKHOUSE_PASSWORD and the MQTT passwords (written by an operator, never by
#     Terraform, so they stay out of its state);
#   - a read-only policy for that path;
#   - Kubernetes sign-in: pods of the release's namespace get that policy, which
#     is what the chart's Vault Agent annotations ask for (role majid);
#   - an audit log on Vault's audit volume;
#   - with database_address set, database users: each pod gets its own TimescaleDB
#     user from database/creds/majid, a member of the majid role that acts as it
#     (so what it creates belongs to majid), dropped when its lease ends. Vault
#     signs in as the `vault` role and rotates that role's password at once, so
#     the one given here (and kept in Terraform's state) stops working.
# Written and validated, not applied.

terraform {
  required_version = ">= 1.9"
  required_providers {
    vault = {
      source  = "hashicorp/vault"
      version = "~> 4.8"
    }
  }
  backend "s3" {}
}

# VAULT_ADDR, VAULT_TOKEN and VAULT_CACERT come from the environment (an operator's
# token, for example from `vault login` through a port-forward).
provider "vault" {}

resource "vault_mount" "secret" {
  depends_on  = [vault_audit.file]
  path        = "secret"
  type        = "kv"
  options     = { version = "2" }
  description = "Ibn Majid service secrets"
}

resource "vault_policy" "majid" {
  depends_on = [vault_audit.file]
  name       = "majid"
  policy     = <<-POLICY
    # The services read their own environment's secrets, and nothing else.
    path "${vault_mount.secret.path}/data/majid/${var.environment}" {
      capabilities = ["read"]
    }
    # Their own database users, when Vault issues them (database_address set).
    path "database/creds/majid" {
      capabilities = ["read"]
    }
  POLICY
}

resource "vault_auth_backend" "kubernetes" {
  depends_on = [vault_audit.file]
  type       = "kubernetes"
}

# Vault runs in the same cluster, so it checks pods' tokens with its own service
# account against the in-cluster API.
resource "vault_kubernetes_auth_backend_config" "this" {
  backend         = vault_auth_backend.kubernetes.path
  kubernetes_host = "https://kubernetes.default.svc"
}

resource "vault_kubernetes_auth_backend_role" "majid" {
  backend                          = vault_auth_backend.kubernetes.path
  role_name                        = "majid"
  bound_service_account_names      = var.service_accounts
  bound_service_account_namespaces = [var.namespace]
  token_policies                   = [vault_policy.majid.name]
  token_ttl                        = 3600
  token_max_ttl                    = 86400
}

# The audit device comes first: a request answered while it is being enabled can
# take effect yet fail its audit, so Vault answers with an error, the provider
# tries again and finds its own mount ("path is already in use"). Everything else
# depends on it.
resource "vault_audit" "file" {
  type = "file"
  options = {
    file_path = "/vault/audit/vault_audit.log"
  }
}

# Database users (ADR 0014, update of 2026-12-31). Each pod's Vault Agent asks for
# one, renews its lease, and before the user expires fetches a new one; the
# service restarts to use it (MAJID_SECRETS_FILE in the chart).
resource "vault_mount" "database" {
  depends_on  = [vault_audit.file]
  count       = var.database_address == "" ? 0 : 1
  path        = "database"
  type        = "database"
  description = "Ibn Majid database users"
}

resource "vault_database_secret_backend_connection" "timescale" {
  count         = var.database_address == "" ? 0 : 1
  backend       = vault_mount.database[0].path
  name          = "timescale"
  allowed_roles = ["majid"]

  postgresql {
    connection_url = "postgresql://{{username}}:{{password}}@${var.database_address}"
    username       = var.database_admin_username
    password       = var.database_admin_password
  }
}

resource "vault_database_secret_backend_role" "majid" {
  count   = var.database_address == "" ? 0 : 1
  backend = vault_mount.database[0].path
  name    = "majid"
  db_name = vault_database_secret_backend_connection.timescale[0].name
  # A member of majid that acts as majid: tables a migration creates belong to
  # majid, not to a user that is dropped later.
  creation_statements = [
    "CREATE ROLE \"{{name}}\" WITH LOGIN PASSWORD '{{password}}' VALID UNTIL '{{expiration}}' IN ROLE majid;",
    "ALTER ROLE \"{{name}}\" SET role TO majid;",
  ]
  revocation_statements = [
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '{{name}}';",
    "DROP ROLE IF EXISTS \"{{name}}\";",
  ]
  default_ttl = var.database_user_ttl
  max_ttl     = var.database_user_max_ttl
}

# Vault takes over its own sign-in password: once rotated, only Vault knows it.
resource "vault_generic_endpoint" "rotate_root" {
  count                = var.database_address == "" ? 0 : 1
  path                 = "${vault_mount.database[0].path}/rotate-root/${vault_database_secret_backend_connection.timescale[0].name}"
  data_json            = "{}"
  disable_read         = true
  disable_delete       = true
  ignore_absent_fields = true
  depends_on           = [vault_database_secret_backend_role.majid]
}
