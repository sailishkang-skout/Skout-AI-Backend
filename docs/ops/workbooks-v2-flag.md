# WORKBOOKS_V2 feature flag (WB2-002)

Controls access to the new Workbooks V2 experience, one workspace at a time. It is stored and read the same way as the other product feature switches (`feature.<key>` entitlements, see `packages/shared/src/product-features.ts`), with one difference: **it is off unless explicitly granted** (`OPT_IN_FEATURES`).

| | |
|---|---|
| Key | `workbooks_v2` (entitlement `feature.workbooks_v2`) |
| Default | **off**. No row, a `false` row, or any value other than boolean `true` all mean off. |
| Gated API | everything under `/api/v1/workbooks-v2/*` → `403 feature_disabled` (`feature: "workbooks_v2"`) |
| Not gated | the legacy `/api/v1/workbooks/*` routes. They stay under the `enrichment` switch and are unchanged. |
| Read by the app | `GET /api/v1/access-request` → `data.features.workbooks_v2` for the signed-in user's own workspace |

## Turn it on or off for a workspace

Through COPS (needs the COPS write permission and an `Idempotency-Key`):

```
PUT /api/v1/cops/workspaces/:workspaceId/features
{ "features": { "workbooks_v2": true } }      # false to turn it off again
```

Switching on is refused with 409 in production for a workspace that has old workbooks, until new runs can start there (`workbooks-v2-legacy.md`).

The change is audited (`access.features_changed`) and applies to the process that handled it at once and to the others within 30 seconds (`WORKSPACE_ACCESS_TTL_MS`).

Customers cannot grant it to themselves: `feature.*` entitlements are platform-managed (`PUT /entitlements/feature.workbooks_v2` → 403). Approving an early-access request never turns it on; the plan presets leave it off, and the approve call may omit it.

## Open beta: every workspace at once

Server setting `WORKBOOKS_V2_OPEN_BETA=true`. On the deployed server it comes from the GitHub environment variable of the same name (environment `hetzner-staging`), read at each deploy. Unset, or anything but `true`, changes nothing.

| While it is on | |
|---|---|
| Who has V2 | every workspace not blocked from it |
| Rows per workbook | 10,000 for a workspace that has V2 only through the beta (`WORKBOOKS_V2_OPEN_BETA_ROW_LIMIT` changes it; a workspace's own `workbooks.row_limit` or its own grant overrides it) |
| Old workbooks | unchanged and writable, except for workspaces switched on individually, which stay archived as before |
| Credit-spending runs | refused in production until `WORKBOOK_CREDIT_HOLDS=shared`, and the app says so beforehand |
| **Switch off one workspace** | `PUT …/features { "features": { "workbooks_v2": false } }`, as always: it also blocks the beta there. Effect within 30 seconds, no deploy |
| Block or unblock the beta only | `{ "features": {}, "block_workbooks_v2_beta": true }` (or `false`): does not touch the workspace's own switch or its old workbooks |
| Switch off for everyone | delete the variable (or set `false`) and deploy again. **There is no instant switch for all at once** |

Switching one workspace on individually still archives its old workbooks, with the same refusal as above.

## How a request is decided

`accessGuard` runs after authentication, on the workspace the user is actually a member of. `X-Workspace-Id` is honoured only for a workspace the user belongs to (otherwise 403), so a user cannot borrow another workspace's flag. If the flag cannot be loaded the guard throws (500); it never lets the request through.

## Frontend

`workbooks_v2` in `src/lib/feature-nav.ts` is also opt-in there: a missing, loading, or failed flag shows the existing Workbooks only, the sidebar entry is hidden, and `/enrichment/workbooks-v2` shows "not on your plan".
