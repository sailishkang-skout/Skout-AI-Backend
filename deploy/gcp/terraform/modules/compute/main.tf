terraform {
  required_providers {
    google = { source = "hashicorp/google" }
  }
}

resource "google_compute_network" "vpc" {
  name                    = "${var.name}-net"
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "subnet" {
  name          = "${var.name}-subnet"
  region        = var.region
  network       = google_compute_network.vpc.id
  ip_cidr_range = "10.30.0.0/24"
}

# Caddy on the node terminates TLS (Let's Encrypt) and routes by path, so 80 and 443 are open.
resource "google_compute_firewall" "web" {
  name          = "${var.name}-web"
  network       = google_compute_network.vpc.name
  source_ranges = var.web_cidrs
  target_tags   = ["swarm-node"]

  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
}

# SSH from admin_cidrs only. Pen test PT-5 (2026-12-03) found 22 open to the internet: deploys now come
# through IAP (below), so admin_cidrs can be [] or a few known addresses, never 0.0.0.0/0.
resource "google_compute_firewall" "ssh" {
  count         = length(var.admin_cidrs) > 0 ? 1 : 0
  name          = "${var.name}-ssh"
  network       = google_compute_network.vpc.name
  source_ranges = var.admin_cidrs
  target_tags   = ["swarm-node"]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

moved {
  from = google_compute_firewall.ssh
  to   = google_compute_firewall.ssh[0]
}

# Google's IAP TCP forwarding range: `gcloud compute start-iap-tunnel` reaches 22 from here, after IAM
# (roles/iap.tunnelResourceAccessor) has checked the caller. Nothing else on the internet can.
resource "google_compute_firewall" "ssh_iap" {
  count         = var.ssh_via_iap ? 1 : 0
  name          = "${var.name}-ssh-iap"
  network       = google_compute_network.vpc.name
  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["swarm-node"]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

# Swarm control and overlay traffic between the nodes (2377/tcp, 7946/tcp+udp, 4789/udp) stays inside the subnet.
resource "google_compute_firewall" "internal" {
  name          = "${var.name}-internal"
  network       = google_compute_network.vpc.name
  source_ranges = [google_compute_subnetwork.subnet.ip_cidr_range]
  target_tags   = ["swarm-node"]

  allow {
    protocol = "tcp"
  }
  allow {
    protocol = "udp"
  }
  allow {
    protocol = "icmp"
  }
}

# Static addresses: the Cloud SQL allow-list is built from them, and they survive a stop/start.
resource "google_compute_address" "node" {
  count  = var.server_count
  name   = "${var.name}-${count.index + 1}-ip"
  region = var.region
}

resource "google_compute_instance" "node" {
  count        = var.server_count
  name         = "${var.name}-${count.index + 1}"
  machine_type = var.machine_type
  zone         = var.zone
  tags         = ["swarm-node"]

  labels = {
    role     = count.index == 0 ? "manager" : "worker"
    stateful = count.index == 0 ? "true" : "false"
  }

  boot_disk {
    initialize_params {
      image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
      size  = var.boot_disk_gb
      type  = "pd-balanced"
    }
  }

  network_interface {
    subnetwork = google_compute_subnetwork.subnet.id
    network_ip = "10.30.0.${10 + count.index}"
    access_config {
      nat_ip = google_compute_address.node[count.index].address
    }
  }

  metadata = {
    ssh-keys               = "${var.ssh_user}:${var.ssh_public_key}"
    block-project-ssh-keys = "true"
  }

  desired_status    = var.running ? "RUNNING" : "TERMINATED"
  resource_policies = var.resource_policies

  scheduling {
    provisioning_model          = var.spot ? "SPOT" : "STANDARD"
    preemptible                 = var.spot
    automatic_restart           = var.spot ? false : true
    on_host_maintenance         = var.spot ? "TERMINATE" : "MIGRATE"
    instance_termination_action = var.spot ? "STOP" : null
  }

  # In-place update (the VM is stopped and started, not recreated).
  dynamic "service_account" {
    for_each = var.service_account_email == null ? [] : [var.service_account_email]
    content {
      email  = service_account.value
      scopes = ["cloud-platform"]
    }
  }

  metadata_startup_script   = templatefile("${path.module}/startup.sh", { ssh_user = var.ssh_user })
  allow_stopping_for_update = true

  # Changing either of these forces Terraform to destroy and recreate the VM, which wipes the boot disk
  # (Swarm state, certificates, Redis and ClickHouse data). The startup script only matters on first boot and
  # the image family moves to a newer image over time, so neither should ever trigger a rebuild. To rebuild
  # on purpose use `terraform apply -replace=module.compute.google_compute_instance.node[0]`.
  lifecycle {
    ignore_changes = [metadata_startup_script, boot_disk[0].initialize_params[0].image]
  }
}
