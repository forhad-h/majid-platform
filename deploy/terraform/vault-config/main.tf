# What Vault holds for Ibn Majid (ADR 0014, update of 2026-12-30), applied once
# Vault from deploy/terraform/aws is running and initialized:
#   - a kv-v2 mount at secret/, where secret/majid/<env> holds DATABASE_URL,
#     CLICKHOUSE_PASSWORD and the MQTT passwords (written by an operator, never by
#     Terraform, so they stay out of its state);
#   - a read-only policy for that path;
#   - Kubernetes sign-in: pods of the release's namespace get that policy, which
#     is what the chart's Vault Agent annotations ask for (role majid);
#   - an audit log on Vault's audit volume.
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
  path        = "secret"
  type        = "kv"
  options     = { version = "2" }
  description = "Ibn Majid service secrets"
}

resource "vault_policy" "majid" {
  name   = "majid"
  policy = <<-POLICY
    # The services read their own environment's secrets, and nothing else.
    path "${vault_mount.secret.path}/data/majid/${var.environment}" {
      capabilities = ["read"]
    }
  POLICY
}

resource "vault_auth_backend" "kubernetes" {
  type = "kubernetes"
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

resource "vault_audit" "file" {
  type = "file"
  options = {
    file_path = "/vault/audit/vault_audit.log"
  }
}
