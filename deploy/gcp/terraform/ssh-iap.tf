# Pen test PT-5 (2026-12-03): SSH on the staging VM was open to the whole internet, because the deploy
# workflow SSHes from GitHub-hosted runners, whose addresses change. The workflow now opens an IAP tunnel
# instead: it signs in to Google with GitHub's OIDC token (no key stored in GitHub), and IAM lets only this
# repository's workflows, as the deploy service account, tunnel to port 22. The SSH key is still needed on
# top of that.
#
# Apply with admin_cidrs = [] or a few /32s (0.0.0.0/0 is refused), then set these GitHub variables on the
# hetzner-staging environment from `terraform output`: GCP_WORKLOAD_IDENTITY_PROVIDER, GCP_DEPLOY_SERVICE_ACCOUNT,
# GCP_INSTANCE, GCP_ZONE. Deploys fail at SSH until the variables are set. Steps: docs/ops/ssh-via-iap.md.

resource "google_project_service" "iap" {
  service            = "iap.googleapis.com"
  disable_on_destroy = false
}

resource "google_service_account" "deploy" {
  account_id   = "${local.prefix}-deploy"
  display_name = "GitHub deploy (IAP tunnel to the Swarm manager)"

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "deploy_tunnel" {
  for_each = toset(["roles/iap.tunnelResourceAccessor", "roles/compute.viewer"])
  project  = var.gcp_project
  role     = each.key
  member   = "serviceAccount:${google_service_account.deploy.email}"
}

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "${local.prefix}-github"
  display_name              = "GitHub Actions"

  depends_on = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub OIDC"

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
  }
  # Tokens from any other repository are refused before IAM is even asked.
  attribute_condition = "assertion.repository == \"${var.github_repository}\""

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account_iam_member" "deploy_from_github" {
  service_account_id = google_service_account.deploy.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${var.github_repository}"
}

output "gcp_workload_identity_provider" { value = google_iam_workload_identity_pool_provider.github.name }
output "gcp_deploy_service_account" { value = google_service_account.deploy.email }
output "gcp_instance" { value = module.compute.instance_names[0] }
output "gcp_zone" { value = var.gcp_zone }
