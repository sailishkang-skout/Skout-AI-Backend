# Infrastructure configuration review (3 December 2026)

Written for: reviewers and the infrastructure owner. **This is a reading of the repository's configuration for the Google Cloud staging environment. No cloud account or running system was inspected**, so it is not a review of deployed settings, and it says nothing about production.

| # | As configured | Risk | Suggested |
|---|---|---|---|
| I1 | Database backups and point-in-time recovery off (`db_backups = false`); deletion protection off | Data loss. Described as acceptable for staging | Must be on for production |
| I2 | Cloud SQL has a public address, restricted to the application nodes' addresses, TLS required | Reachable from the internet if that list is widened | Private address for production; verify certificates |
| I3 | Redis in the swarm has no password and no published port | Any compromised container in the network can read and write queues and caches | Set a password |
| I4 | One service account and storage key with object admin on all three buckets | One leaked key reaches exports, email data and scrape data | A key per bucket or service |
| I5 | Buckets: uniform access, public access prevented; no soft-delete policy, so Google's default likely applies | Erased exports stay restorable for the retention time | See WB2-090 notes |
| I6 | Ports 80 and 443 open to the world by default; SSH limited to `admin_cidrs` | As intended; the SSH list was not seen | Confirm the deployed value |
| I7 | Database passwords are generated into Terraform state | State access is database access | Restrict and encrypt state |
| I8 | Exports bucket CORS allows PUT and GET from the CustomerOps origin | Intended for presigned uploads | Confirm the origin list |

Not reviewed: IAM beyond the files above, the VM image, GitHub environment secrets, network logs, monitoring, the website edge.
