# Vault for the services' secrets (ADR 0014, update of 2026-12-30): the official
# chart on EKS, three servers with integrated Raft storage, unsealed by AWS KMS so a
# restarted pod comes back without anyone typing unseal keys. Its listener takes TLS
# only, with a certificate from the stores' CA. The services' pods read their
# secrets through the Vault Agent injector (secrets.vault in the chart); what Vault
# itself holds (the kv mount, the majid policy, Kubernetes sign-in) is set up by
# deploy/terraform/vault-config once Vault is running. Written and validated, not
# applied.

resource "aws_kms_key" "vault" {
  description             = "${local.name} Vault auto-unseal"
  enable_key_rotation     = true
  deletion_window_in_days = 30
}

resource "aws_kms_alias" "vault" {
  name          = "alias/${local.name}-vault-unseal"
  target_key_id = aws_kms_key.vault.key_id
}

# Vault's pods reach KMS as this role, through EKS Pod Identity: no keys exist.
resource "aws_eks_addon" "pod_identity" {
  cluster_name = aws_eks_cluster.this.name
  addon_name   = "eks-pod-identity-agent"
}

data "aws_iam_policy_document" "vault_assume" {
  statement {
    actions = ["sts:AssumeRole", "sts:TagSession"]
    principals {
      type        = "Service"
      identifiers = ["pods.eks.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "vault_unseal" {
  statement {
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:DescribeKey"]
    resources = [aws_kms_key.vault.arn]
  }
}

resource "aws_iam_role" "vault" {
  name               = "${local.name}-vault"
  assume_role_policy = data.aws_iam_policy_document.vault_assume.json
}

resource "aws_iam_role_policy" "vault_unseal" {
  name   = "kms-unseal"
  role   = aws_iam_role.vault.id
  policy = data.aws_iam_policy_document.vault_unseal.json
}

resource "aws_eks_pod_identity_association" "vault" {
  cluster_name    = aws_eks_cluster.this.name
  namespace       = "vault"
  service_account = "vault"
  role_arn        = aws_iam_role.vault.arn
}

# Vault's server certificate, from the stores' CA, for its in-cluster names.
resource "tls_private_key" "vault" {
  algorithm   = "ECDSA"
  ecdsa_curve = "P256"
}

resource "tls_cert_request" "vault" {
  private_key_pem = tls_private_key.vault.private_key_pem
  dns_names = concat(
    ["vault", "vault.vault", "vault.vault.svc", "vault.vault.svc.cluster.local", "*.vault-internal", "*.vault-internal.vault.svc.cluster.local"],
    [for i in range(3) : "vault-${i}.vault-internal"],
  )
  ip_addresses = ["127.0.0.1"]
  subject {
    common_name = "vault.vault.svc"
  }
}

resource "tls_locally_signed_cert" "vault" {
  cert_request_pem      = tls_cert_request.vault.cert_request_pem
  ca_private_key_pem    = tls_private_key.store_ca.private_key_pem
  ca_cert_pem           = tls_self_signed_cert.store_ca.cert_pem
  validity_period_hours = 24 * 365 * 2
  early_renewal_hours   = 24 * 30
  allowed_uses          = ["digital_signature", "key_encipherment", "server_auth", "client_auth"]
}

resource "kubernetes_namespace" "vault" {
  metadata {
    name = "vault"
  }
}

resource "kubernetes_secret" "vault_tls" {
  metadata {
    name      = "vault-tls"
    namespace = kubernetes_namespace.vault.metadata[0].name
  }
  data = {
    "tls.crt" = tls_locally_signed_cert.vault.cert_pem
    "tls.key" = tls_private_key.vault.private_key_pem
    "ca.crt"  = tls_self_signed_cert.store_ca.cert_pem
  }
}

# The services' namespace gets the CA, so their Vault Agents check Vault's
# certificate (prod overlay: vault.hashicorp.com/tls-secret and ca-cert).
resource "kubernetes_namespace" "majid" {
  metadata {
    name = "majid"
  }
}

resource "kubernetes_secret" "vault_ca" {
  metadata {
    name      = "vault-ca"
    namespace = kubernetes_namespace.majid.metadata[0].name
  }
  data = {
    "ca.crt" = tls_self_signed_cert.store_ca.cert_pem
  }
}

resource "helm_release" "vault" {
  name       = "vault"
  namespace  = kubernetes_namespace.vault.metadata[0].name
  repository = "https://helm.releases.hashicorp.com"
  chart      = "vault"
  version    = var.vault_chart_version
  wait       = false

  values = [templatefile("${path.module}/vault-values.yaml.tftpl", {
    region     = var.region
    kms_key_id = aws_kms_key.vault.key_id
    replicas   = 3
  })]

  # Its Raft storage is on gp3 volumes from the EBS CSI driver.
  depends_on = [aws_eks_pod_identity_association.vault, aws_eks_addon.pod_identity, kubernetes_secret.vault_tls, kubernetes_storage_class.gp3]
}
