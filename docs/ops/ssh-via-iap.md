# SSH to staging through IAP (pen test PT-5)

The internal pen test on 2026-12-03 found port 22 on the staging VM open to the whole internet. It was open because the
deploy workflow SSHes from GitHub-hosted runners, whose addresses change. Now:

- The workflow signs in to Google with GitHub's OIDC token (no key stored in GitHub) and opens an IAP tunnel to 22.
  Only this repository's workflows can use the deploy service account (`ssh-iap.tf`).
- The firewall allows 22 from Google's IAP range (`35.235.240.0/20`) and from `admin_cidrs`, which may no longer be
  `0.0.0.0/0`. The SSH key and the host key check are unchanged.
- Until the GitHub variables below are set, the workflow connects directly, as before.

## Applying it (Aditya)

1. In the tfvars, set `admin_cidrs` to `[]` or a few `/32`s. With `0.0.0.0/0`, the plan stops on purpose.
2. `terraform plan`. Check it shows only these changes: the IAP API turned on, the `-deploy` service account and its two
   roles, the GitHub workload identity pool and provider, the `-ssh-iap` firewall rule, and changes to the `-ssh` rule
   (it moves to `ssh[0]`, or is removed when `admin_cidrs` is empty). Nothing on the VM or the database.
3. `terraform apply`.
4. Copy the four outputs into the `hetzner-staging` environment's variables in GitHub:

   | Variable | Output |
   |---|---|
   | `GCP_WORKLOAD_IDENTITY_PROVIDER` | `gcp_workload_identity_provider` |
   | `GCP_DEPLOY_SERVICE_ACCOUNT` | `gcp_deploy_service_account` |
   | `GCP_INSTANCE` | `gcp_instance` |
   | `GCP_ZONE` | `gcp_zone` |

5. Re-run the latest staging deploy during working hours. The "Open the IAP tunnel" step should pass.
6. Check from outside: `nc -vz -w 5 <MANAGER_IP> 22` times out.

Deploys pushed between step 3 and step 4 fail at the SSH step. Re-run them after step 4.

## SSH by hand

Grant yourself `roles/iap.tunnelResourceAccessor`, then:

```sh
gcloud compute ssh deploy@<GCP_INSTANCE> --zone <GCP_ZONE> --tunnel-through-iap
```

## Rolling back

Delete the four GitHub variables (the workflow goes back to direct SSH) and add the runner range back to `admin_cidrs`.
That reopens PT-5, so only do it to unblock a deploy, and reverse it the same day.
