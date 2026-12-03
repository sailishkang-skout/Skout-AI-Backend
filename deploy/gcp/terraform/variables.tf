variable "environment" {
  type    = string
  default = "staging"
}

variable "gcp_project" {
  type        = string
  description = "Google Cloud project ID (not the display name)."
}

variable "gcp_region" {
  type    = string
  default = "us-east1"
}

variable "gcp_zone" {
  type    = string
  default = "us-east1-b"
}

variable "base_domain" {
  type        = string
  description = "Domain whose DNS stays where it is (BigRock). The app is served at stg.<base_domain>."
}

variable "ssh_public_key" {
  type        = string
  description = "Contents of the deploy public key (ssh-ed25519 AAAA...)."
}

variable "ssh_user" {
  type        = string
  default     = "deploy"
  description = "Login user created from instance metadata. GCE does not allow root SSH."
}

variable "admin_cidrs" {
  type        = list(string)
  default     = []
  description = "CIDRs allowed to SSH to the nodes directly, besides IAP. Keep it empty or a few /32s; never 0.0.0.0/0 (pen test PT-5)."

  validation {
    condition     = !contains(var.admin_cidrs, "0.0.0.0/0") && !contains(var.admin_cidrs, "::/0")
    error_message = "admin_cidrs must not open SSH to the whole internet (pen test PT-5). Deploy through IAP (ssh-iap.tf) instead."
  }
}

variable "ssh_via_iap" {
  type        = bool
  default     = true
  description = "Allow SSH from Google's IAP range, so deploys and people reach 22 through `gcloud compute start-iap-tunnel`."
}

variable "github_repository" {
  type        = string
  default     = "sailishkang-skout/Skout-AI-Backend"
  description = "owner/name of the repository whose deploy workflow may open an IAP tunnel (ssh-iap.tf)."
}

variable "web_cidrs" {
  type        = list(string)
  default     = ["0.0.0.0/0"]
  description = "CIDRs allowed to reach ports 80 and 443 (Caddy terminates TLS on the node)."
}

variable "server_count" {
  type        = number
  default     = 1
  description = "Staging runs on one node by default to keep credit burn low; set 2 for a second node."
}

variable "machine_type" {
  type        = string
  default     = "e2-standard-2"
  description = "2 vCPU / 8 GB. With the outbound workers off, staging uses roughly 4-5 GB. Resize up (stop/start) if it runs short."
}

variable "spot" {
  type        = bool
  default     = false
  description = "Spot VM: about 65% cheaper, but Google can reclaim it at any time and it stays stopped until restarted. In October 2026 us-east1-b reclaimed it twice within 11 minutes of a start, so the default is a standard VM; with the working-hours schedule that costs roughly $17/month against $6."
}

variable "running" {
  type        = bool
  default     = true
  description = "Pause switch. false stops the VM and the database so compute stops billing (disks and the static IP still do)."
}

variable "boot_disk_gb" {
  type        = number
  default     = 30
  description = "Boot disk size. Holds the Docker images and the Redis/ClickHouse volumes."
}

variable "db_tier" {
  type        = string
  default     = "db-g1-small"
  description = "Cloud SQL shared-core: 1.7 GB, about half the price of db-custom-1-3840. No SLA, fine for staging. If apps hit 'too many connections', move up to db-custom-1-3840."
}

variable "db_disk_gb" {
  type    = number
  default = 10
}

variable "db_disk_type" {
  type        = string
  default     = "PD_HDD"
  description = "PD_HDD is cheapest; use PD_SSD for production."
}

variable "db_backups" {
  type        = bool
  default     = false
  description = "Automated backups and point-in-time recovery. Off for staging (the data is disposable); turn on for production."
}

variable "storage_location" {
  type    = string
  default = "US-EAST1"
}

variable "schedule_enabled" {
  type        = bool
  default     = true
  description = "Run the VM and the database only during working hours (see schedule_days and the times in schedule.tf). Disks and the static IP still bill while stopped."
}

variable "schedule_days" {
  type        = string
  default     = "1-5"
  description = "Cron day-of-week field for the schedule: \"1-5\" = Monday to Friday, \"*\" = every day."
}

variable "browser_upload_origins" {
  type        = list(string)
  default     = ["https://ops-stg.skoutai.io"]
  description = "Origins allowed to PUT/GET objects in the exports bucket straight from the browser (CustomerOps contract PDF upload via presigned URL). Add the prod CustomerOps domain when it goes live."
}

variable "alert_email" {
  type        = string
  default     = ""
  description = "Where Cloud Monitoring sends alerts. Empty creates the metrics and dashboard but no alert policies."
}

variable "ops_alert_webhook_secret" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Basic-auth password for the in-app ops alert webhook; must equal OPS_ALERT_WEBHOOK_SECRET in the API env. Empty creates no webhook channel. Pass it with TF_VAR_ops_alert_webhook_secret, never in a committed file."
}

variable "ops_alert_webhook_url" {
  type        = string
  default     = "https://stg.skoutai.io/api/v1/webhooks/ops-alerts"
  description = "The API's in-app ops alert endpoint."
}

variable "ignore_payment_webhook_rejections" {
  type        = bool
  default     = true
  description = "Leave payment_webhooks_rejected_24h out of the critical and warn alerts. True on staging, where Razorpay dashboard test payments match no payment request."
}

variable "alert_on_missing_health_report" {
  type        = bool
  default     = false
  description = "Alert when no CustomerOps health report arrives for 30 minutes. Keep false while the working-hours schedule stops the VM overnight and at weekends, or it pages every night."
}
