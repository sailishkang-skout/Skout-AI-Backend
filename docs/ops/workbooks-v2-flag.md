# WORKBOOKS_V2 feature flag (WB2-002)

Controls access to the new Workbooks V2 experience, one workspace at a time. It is stored and read the same way as the other product feature switches (`feature.<key>` entitlements, see `packages/shared/src/product-features.ts`), with one difference: it is in open beta, so a workspace has it without a switch of its own.

**Workbooks V2 is in open beta: every workspace has it unless blocked.** There is no server setting; the code gives it.

| | |
|---|---|
| Key | `workbooks_v2` (entitlement `feature.workbooks_v2`): a workspace's **own grant**, which also archives its old workbooks |
| Block | entitlement `feature.workbooks_v2_blocked` true: no V2 for that workspace |
| Gated API | everything under `/api/v1/workbooks-v2/*` → `403 feature_disabled` for a blocked workspace |
| Not gated | the legacy `/api/v1/workbooks/*` routes. They stay under the `enrichment` switch, writable unless the workspace has its own grant |
| Read by the app | `GET /api/v1/access-request` → `data.features.workbooks_v2`, `data.legacyWorkbooksArchived`, `data.workbookRunsAvailable` |

## Turn it on or off for a workspace

Through COPS (needs the COPS write permission and an `Idempotency-Key`):

```
PUT /api/v1/cops/workspaces/:workspaceId/features
{ "features": { "workbooks_v2": true } }      # false to turn it off again
```

Switching on is refused with 409 in production for a workspace that has old workbooks, until new runs can start there (`workbooks-v2-legacy.md`).

The change is audited (`access.features_changed`) and applies to the process that handled it at once and to the others within 30 seconds (`WORKSPACE_ACCESS_TTL_MS`).

Customers cannot grant it to themselves: `feature.*` entitlements are platform-managed (`PUT /entitlements/feature.workbooks_v2` → 403). Approving an early-access request never turns it on; the plan presets leave it off, and the approve call may omit it.

## The open beta

| | |
|---|---|
| Rows per workbook | 100,000, however the workspace has V2 (PRD D9); a workspace's `workbooks.row_limit` overrides it |
| Old workbooks | unchanged and writable; only an own grant archives them |
| Credit-spending runs | refused in production until the GitHub environment variable `WORKBOOK_CREDIT_HOLDS` is set to exactly `shared` and a deploy has run (billing owner's approval: `../api/workbooks-v2-billing.md`). The app says so beforehand, and the person sees "Running columns is not available yet" if they try |
| **Switch off one workspace** | `PUT …/features { "features": { "workbooks_v2": false } }`: removes any grant and blocks it. Within 30 seconds, no deploy |
| Block or unblock only | `{ "features": {}, "block_workbooks_v2_beta": true }` (or `false`) |
| Switch off for everyone | **revert the code and deploy**. There is no setting for it |

A `workbooks_v2` value that only repeats what the workspace has, sent together with other switches, is ignored.

## How a request is decided

`accessGuard` runs after authentication, on the workspace the user is actually a member of. `X-Workspace-Id` is honoured only for a workspace the user belongs to (otherwise 403), so a user cannot borrow another workspace's flag. If the flag cannot be loaded the guard throws (500); it never lets the request through.

## Frontend

`workbooks_v2` in `src/lib/feature-nav.ts` is also opt-in there: a missing, loading, or failed flag shows the existing Workbooks only, the sidebar entry is hidden, and `/enrichment/workbooks-v2` shows "not on your plan".
