# Only the platform's images that this repository's workflows signed, with their
# SBOM attested, may run (ADR 0014, update of 2027-01-02): Kyverno, and the policy
# from deploy/helm/image-policy. Publish the images with .github/workflows/images.yml
# (which signs them) before the first deploy: with the policy enforcing, an
# unsigned image's pods are refused.
resource "helm_release" "kyverno" {
  name             = "kyverno"
  namespace        = "kyverno"
  create_namespace = true
  repository       = "oci://ghcr.io/kyverno/charts"
  chart            = "kyverno"
  version          = var.kyverno_chart_version
  wait             = true

  values = [yamlencode({
    # Three admission controllers, so a node drain never leaves pods unchecked.
    admissionController = { replicas = 3 }
  })]
}

resource "helm_release" "image_policy" {
  name      = "image-policy"
  namespace = "kyverno"
  chart     = "${path.module}/../../helm/image-policy"

  values = [yamlencode({
    images        = var.signed_images
    failureAction = var.image_policy_action
  })]
  depends_on = [helm_release.kyverno]
}
