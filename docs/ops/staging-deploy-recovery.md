# Staging deployment recovery (3–4 December 2026)

Written for: the operator with Google Cloud access to the staging project, and whoever reviews the deploy changes.

**State: not yet deployed.** Nothing has been deployed since 3 December 11:57 UTC. The tunnel change (#383) was merged and works; the first deploy with it then stopped at a later step (next section). The server has not been inspected. Treat it as production: `www.skoutai.io/app` is served by it.

## 4 December, 07:08–07:25 UTC: the first deploy through the tunnel

Run [47286832231](https://github.com/sailishkang-skout/Skout-AI-Backend/actions/runs/47286832231), merge of #383. Images built, the tunnel opened and the manager answered. In *Free disk on the cluster* the prune succeeded (11.72 GB reclaimed), then the disk report after it failed:

```
Error response from daemon: failed to retrieve container list: rw layer snapshot not found for container cc85556cec51c9d2f220bae84e97b8aad11d5de9afc9dc6ff17384be3f649e53
```

Migrations and the stack deploy were skipped. API, CRM, sign-in and signing keys answered 200 afterwards. The report is now allowed to fail, with a warning. **The broken container record has not been looked at**, and whether it affects the next prune is not known. An operator should check it on the manager:

```bash
docker ps -a                       # may fail with the same message
docker inspect cc85556cec51c9d2f220bae84e97b8aad11d5de9afc9dc6ff17384be3f649e53
docker rm -f cc85556cec51c9d2f220bae84e97b8aad11d5de9afc9dc6ff17384be3f649e53   # only if it belongs to no running service
docker system df                   # should answer again
```

If it cannot be removed, stop and decide before anything more: restarting Docker interrupts the running services.

## Likely cause, found 4 December

**Port 22 was closed to GitHub's runners before the workflow that goes round it was merged.**

| Evidence | Source |
|---|---|
| The pen test of 3 December found port 22 open to the whole internet (PT-5). Its fix, in the unmerged pull request #379, closes it and deploys through a Google IAP tunnel | `docs/ops/ssh-via-iap.md` on that branch |
| The four variables that fix needs (`GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOY_SERVICE_ACCOUNT`, `GCP_INSTANCE`, `GCP_ZONE`) were added to `hetzner-staging` on 3 December at 11:59 UTC, three minutes after the last successful deploy ended. Its runbook sets them after `terraform apply` | GitHub environment variables |
| The next deploy that reached SSH, at 13:12 UTC, timed out on port 22 | run 47110992527 |
| On 4 December at 12:00 IST the server was up (HTTPS and health 200) and port 22 timed out from outside, from a network that reaches other hosts on port 22 | checked from a laptop |

**Not confirmed on Google Cloud:** whoever applied the change, or an operator with access, should confirm that `skout-staging-ssh` no longer admits `0.0.0.0/0` and that `skout-staging-ssh-iap` exists.

The deploy workflow now opens the tunnel when those variables are set, with the same steps as #379; the SSH key and host key check are unchanged. #379 itself cannot deploy as it stands: its workflow file does not parse (a line break inside the `printf` of `API_KEY_ENCRYPTION_KEY`, near line 171), which is why GitHub recorded a failed run 47268057099 with no jobs. Whichever of the two merges second has to keep one copy of the tunnel steps.

## What happened

| Time (UTC, 3 December) | Run | Result |
|---|---|---|
| 11:16–11:56 | [47094401096](https://github.com/sailishkang-skout/Skout-AI-Backend/actions/runs/47094401096), `d4bf95bf` | **Last successful deploy.** 0 new migrations, smoke test 10/10 |
| 12:58–13:02 | [47110924803](https://github.com/sailishkang-skout/Skout-AI-Backend/actions/runs/47110924803), `cc883285` (#377) | Failed pushing an image: GitHub's registry authorisation service answered `permission_denied … circuit breaker is open`. A fault on the registry's side, not a setting here: the next run pushed all ten images |
| 13:02–13:16 | [47110992527](https://github.com/sailishkang-skout/Skout-AI-Backend/actions/runs/47110992527), `3af67f48` (#378), attempt 1 | `ssh: connect to host … port 22: Connection timed out` at the first step that needed the server. Migrations and the stack deploy never ran. The old rollback step ran, could not reach the server either, and **still reported success** |
| 13:23–13:36 | the same, attempt 2 | The same symptom; cancelled before the rollback step |

The connection to port 22 **never opened**; it was not a session that dropped. During attempt 2 the public site and `/api/v1/health` answered over HTTPS, so the machine was up. **The cause is not known.** To be ruled in or out on the server: the SSH firewall rule, `fail2ban` (the startup script installs it), a hung or saturated SSH daemon, and memory or disk exhaustion.

## What should be running

Not confirmed on the server. From the last successful run:

| Repository | Commit |
|---|---|
| Backend (image tag `stg-d4bf95b`) | `d4bf95bf6586679dfc51b6379ab568cf66949e66` |
| Frontend | `e59afe387b1376129cea616d7a1354c996f9e37c` (includes #204) |
| Email Intelligence | `4958b1ec148bef73a9087b39dc8f472bb93f7386` |
| Warm-Up Tool | `f54afa18a028264ca017966b14096551cd86e13e` |
| CustomerOps | `7ae262b97c354edee6a0d61e21dccee773b9e546` |

All ten `stg-d4bf95b` images were still in the registry on 4 December, so the rollback target exists.

**Merged and not deployed:** #377 (Apollo key) and #378 (V2 rollback and monitoring). Between `d4bf95bf` and `3af67f48` there are **no new migrations and no change under `deploy/` or `.github/`**.

## When the server is up

`deploy/gcp/terraform/schedule.tf`: Monday to Friday, database from 09:40 and VM from 09:50, both stopped from 22:00 IST. At 00:34 IST on 4 December neither `stg.skoutai.io` nor `www.skoutai.io/app` answered, which fits that schedule (the marketing site `www.skoutai.io/` answered). A deploy outside those hours fails at SSH. **Merging anything into `develop` starts a deploy**, so merge inside them.

## Rollback behaviour, tried on a throwaway Swarm

A real Docker 27.5.1 Swarm nested in a container on a laptop, three services, 4 December. **Not the staging server.**

| Situation | Old step (`docker service rollback` on every service) | `release-guard.sh` |
|---|---|---|
| A deploy that updated one service, saw a second fail and be put back by Swarm, and never reached a third | the third service **moved one release further back** (the failed one's second rollback was refused) | only the updated service returned; the other two left alone |
| Failure before any service changed | not run on this Swarm; it acts on every service | nothing rolled back |
| Every service re-deployed without a change | | nothing rolled back |
| Manager unreachable | reported success on 3 December | fails, saying the rollback was not done |

## Operator checks

All read-only. Do not turn off SSH host verification, open port 22 more widely, or paste keys or tokens anywhere.

### 1. Google Cloud

```bash
PROJECT=<staging project id>; ZONE=us-east1-b
gcloud compute instances describe skout-staging-1 --zone $ZONE --project $PROJECT \
  --format='yaml(status,lastStartTimestamp,lastStopTimestamp,scheduling.provisioningModel,networkInterfaces[0].accessConfigs[0].natIP,resourcePolicies)'
# The address should be the static 35.196.139.120, which is also the repository variable MANAGER_IP and the DNS record.
gcloud compute operations list --project $PROJECT --filter='targetLink~skout-staging-1 AND insertTime>2026-12-03T11:00:00Z' \
  --format='table(insertTime,operationType,user,status)'
gcloud compute firewall-rules describe skout-staging-ssh --project $PROJECT --format='yaml(sourceRanges,allowed,disabled,targetTags)'
# GitHub's runners connect from changing addresses: the ranges must still admit them as they did at 11:50 UTC on 3 December.
gcloud logging read 'resource.type="gce_firewall_rule" AND timestamp>="2026-12-03T11:00:00Z"' --project $PROJECT --limit 20
gcloud compute instances get-serial-port-output skout-staging-1 --zone $ZONE --project $PROJECT | grep -iE 'out of memory|oom|no space|I/O error' | tail -40
gcloud sql instances describe skout-staging-pg --project $PROJECT \
  --format='yaml(state,settings.activationPolicy,settings.tier,settings.backupConfiguration.enabled,settings.backupConfiguration.pointInTimeRecoveryEnabled)'
```

Backups and point-in-time recovery are **off by default** for staging (`db_backups = false`), although the deploy log prints a "point-in-time restore" note. Check which is true before relying on it.

### 2. On the server (from an address the firewall rule allows)

```bash
systemctl status ssh docker --no-pager
sudo journalctl -u ssh --since '2026-12-03 12:50' --until '2026-12-03 13:45' --utc --no-pager | tail -80
sudo fail2ban-client status sshd
sudo journalctl -u fail2ban --since '2026-12-03 12:00' --utc --no-pager | grep -i ban | tail -40
sudo sshd -T | grep -iE '^(maxstartups|maxsessions|logingracetime)'
uptime; free -m; df -h / /var/lib/docker
sudo journalctl -k --since '2026-12-03 12:00' --utc --no-pager | grep -iE 'out of memory|oom-kill|blocked for more than' | tail -40
docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}}'   # expect: active true
docker node ls
docker system df
for s in $(docker service ls --format '{{.Name}}'); do
  echo "$s $(docker service ls --filter name=$s --format '{{.Replicas}}' | head -1) $(docker service inspect $s --format '{{.Spec.TaskTemplate.ContainerSpec.Image}} {{if .UpdateStatus}}{{.UpdateStatus.State}}{{end}}')"
done
docker pull ghcr.io/sailishkang-skout/skout-api:stg-d4bf95b   # registry reachable from the server
```

Send back the output with addresses of third parties removed. Expected images: `stg-d4bf95b`. Anything else, or a state starting `rollback`, is a finding.

### 3. GitHub settings (repository owner)

- `GHCR_PULL_TOKEN` in the `hetzner-staging` environment: not expired, `read:packages` only.
- **The `skout-ops` package can be read without signing in**, although its source repository is private. Check every package's visibility. Making one private needs the pull token to keep access to it; try on the server with the `docker pull` above.
- The 3 December web build printed `GATE_TOKEN is empty — /app access gate will be DISABLED`. Confirm that is intended.
- `develop` has no branch protection, and a push to it deploys. Decide whether a review should be required.

## Deploying, once the server is healthy

1. Inside working hours, with the checks above clean.
2. Have the deploy-pipeline pull request (#383) reviewed. Merging it deploys `develop`, which brings #377 and #378. Merge nothing else with it. The frontend, CustomerOps and the two tools are built from whatever their branches hold at that moment: check nothing unapproved has been merged there. The run's summary now lists each commit.
3. Watch these steps: *Check the Swarm manager answers*, *Run migrations*, *Deploy stack*, *Wait for services to converge*, *Fail if any service rolled back*, *Smoke test*.
4. If it fails after *Deploy stack*, read the *Roll back on failure* step: it names what it rolled back and fails if it could not. Migrations are not reversed; they have to stay compatible with the previous release.

Do not set `WORKBOOK_CREDIT_HOLDS`, and do not enable Workbooks V2 for any customer workspace.

## Smoke tests after the deploy

The pipeline's own smoke test covers API, CRM, web and internal health and worker replica counts. The rest needs a person with an internal test workspace on staging; nobody's customer data, no paid lookups.

| # | Check | Expected |
|---|---|---|
| 1 | Sign in; open the workspace | works |
| 2 | Workbooks V2 off for the test workspace | V2 routes answer `403 feature_disabled`; old Workbooks writable |
| 3 | Switch V2 on for **that workspace only**, through CustomerOps | it is refused (409) for a workspace with old workbooks: use one without. Switch it off again afterwards |
| 4 | List workbooks; open one | loads |
| 5 | Import a small invented CSV | rows and counts match the file |
| 6 | Add an input and a formula column | formula values appear |
| 7 | Preview a run on an enrichment column | a cost is shown; **starting it answers `RUNS_UNAVAILABLE`** and nothing is charged |
| 8 | The same as a member without `enrichment.run` | refused |
| 9 | Export and download | file matches the rows |
| 10 | `docker service logs --since 30m skout_api` (and `skout_worker` if it has replicas), crm, web | no new errors |
| 11 | Lists, Search, CRM and the old Workbooks page | no regression |
