# Workbooks: live status, the run failure, and what is still blocked

Written for: the product owner, the release owner, the billing owner and engineering reviewers. 10 December 2026.

Checked against `develop` 4a886fd3 (deployed 10 December 09:43 IST), `workbook-prd.docx` and `workbook-tasks.docx`.

## 1. Is it released?

**Yes.** Backend #401 and frontend #219 were merged on 9–10 December and deployed; both merge commits are ancestors of the deployed commit, and every deploy since has succeeded. Workbooks is no longer switched on per workspace: the code gives it to every workspace that is not blocked.

Checked while signed in to `www.skoutai.io` as the product owner on 10 December. The sidebar shows Enrichment → **Waterfall** and **Workbooks**; the Workbooks page loads and lists workbooks. The production API answers:

| `GET /api/v1/access-request` | |
|---|---|
| `features.workbooks_v2` | `true` — the open beta is live |
| `workbookRunsAvailable` | **`false`** — the reported bug, confirmed by the server itself |
| `legacyWorkbooksArchived` | `false` — older workbooks still writable, as intended |
| the workbook's `rowLimit` | `10000` — the beta limit is in force |

**What live means today**

| | |
|---|---|
| Reachable | Yes: Enrichment → Workbooks |
| Build, import, edit, export | Built and tested; not re-checked against production by me (see §5) |
| **Running a column that spends Data Credits** | **Refused.** This is the reported bug: see §2 |
| Google Sheets import | Offered, but the server has no Google credentials |

## 2. The run failure: root cause and fix

What the person sees, from the screenshot: *"The run could not be started. Running columns is not available yet. Nothing was started or charged."*

**This is not a fault in the run engine.** It is a deliberate billing gate:

```
mayHold = nodeEnv !== "production" || setting === "shared"     (workbook-credit-holds.ts)
```

A deployed server runs with `NODE_ENV=production`. Until `WORKBOOK_CREDIT_HOLDS=shared` is set there are no credit reservations, so `startRun` refuses with `RUNS_UNAVAILABLE` (503) before anything starts. The preview still works, which is why a person only meets this after setting the whole column up.

**A second problem, now fixed in code:** the setting could not be switched on at all. It was not in the deploy workflow, so the only way to set it was to rewrite the whole `ENV_API` secret. It is now a GitHub environment variable (`WORKBOOK_CREDIT_HOLDS`, environment `hetzner-staging`) that reaches the API only when it says exactly `shared`. **It is off, and turning it on is the billing owner's decision** (`../api/workbooks-v2-billing.md`, "Before production").

**Both sides are pinned by tests** (`workbook-v2-runs.engine.test.ts`, "the production switch for runs that spend Data Credits"), against a real database, with the config a deployed server has:

| With `NODE_ENV=production`, against a real database | Result |
|---|---|
| No setting | Run refused `RUNS_UNAVAILABLE` 503; no run row, no cells, nothing charged. Preview still answers |
| `WORKBOOK_CREDIT_HOLDS=shared` | Run completes: cells written with real values, two found and one miss, each found value charged once, balance down by exactly 20, no reservation left open |

**A second thing blocks this account specifically.** The live page also says: *"You don't have access to run columns or push to a CRM. Workspace owners and admins do; ask one of them."* The signed-in account is a **member** of its workspace, and `enrichment.run` is for owners and admins only. So even after the billing switch, this person could not start a run until an owner raises their role or runs it for them.

**Still to check once it is switched on** (cannot be checked from here): that managed provider keys are set on the server. They live inside the `ENV_API` secret. Without them a run would finish with every row "not found" — working, but useless.

**Proved end to end in a real browser** against a local stack with the switch on: a four-row workbook ran to completion — 2 found, 1 not found, 1 error — the found addresses were written into the cells, and only the found values were charged.

## 3. Deleting rows and columns

Both endpoints already existed and are well covered by backend tests (a column delete removes its cells and runs and renumbers the rest; row deletes are audited, refuse unknown ids and never touch another workspace). **Neither had any way to reach it in the app**: `deleteColumn` had no caller at all, and `deleteRows` was only used by undo.

Added, following the patterns already in the grid:

- **Delete rows** — tick rows, then "Delete N rows" in the toolbar. Every shown row ticked under a filter is resolved through the API first, so what is deleted is what was ticked.
- **Delete a column** — the Columns panel, beside rename, freeze and move.
- Both ask first, say plainly that it cannot be undone and that no credits are given back, and keep the window open with the reason if the API refuses.
- A column another column uses is refused by the API with its name, and nothing is deleted.
- Saved views stop filtering and sorting by a deleted column (the API already did this).

## 4. Internal version names removed

"Workbooks V2" and the "Beta" badge are gone from what customers see: the page heading, the workbook screen, the help guide and its title, the links from Prospect Search, and the error messages. The sidebar already said "Workbooks" (the older one is "Waterfall"). Code, file names, routes, tests and documents keep the internal name. No new version name was introduced.

Two guide passages were also wrong, not just internally named: they said the feature is switched on per workspace and that having it makes the older workbooks read-only. Neither is true since the open beta, so both were corrected.

## 4b. A bug found in that work, and fixed

The first version of the column delete put its question inside the Columns panel. The panel closes on a pointer going down anywhere outside it, and the question is drawn at the top of the page, so pressing **Delete column** closed the panel, took the question down with it, and **sent nothing**. The window looked like it had worked.

The component test passed anyway, because that teardown does not happen in a test renderer. Only driving a real browser showed it. The question now belongs to the grid, and a test reproduces the panel closing (it fails against the old arrangement).

## 4c. Letting one member run columns (PRD WB-2)

The PRD says: *"Members with the `enrichment.run` permission can run columns; others can edit cells and formulas but not spend credits."* Only the built-in Owner and Admin roles carried it (migration 0178), and per-member permissions are reachable only from the internal operations portal, so **a workspace had no way to let one member run columns without making them an admin.** The product owner's own live account hits exactly this: *"You don't have access to run columns or push to a CRM."*

Added: a system role carrying `enrichment.run` **and nothing else**, granted per member beside their own role.

- Settings → Team: a "Can run enrichment" tick on each member's row, for Owners and Admins to set.
- `PUT /api/v1/team/members/:userId/enrichment-run` with `{ "allowed": true | false }`.
- Offered on members only. An Owner or Admin already runs through their role and is refused with "Change their role instead", so nobody gets a grant that does nothing.
- It survives a later role change, since changing the coarse role replaces only the base grant.
- Nobody can change their own, a member cannot grant it, and another workspace's member is not found.

**It spends money.** Anyone given it can start runs that use the workspace's Data Credits. Only an Owner or Admin can give it, and the permission carries nothing else: no team, billing, workspace or operations access (pinned by a test).

## 4d. The three integrations, checked against the live workspace

Signed in to `www.skoutai.io` on 10 December, against the product owner's own connections.

| | What the live system does |
|---|---|
| **HubSpot contacts** | **Works.** 296 fields read from portal 247733401; an import of 2 contacts completed and both rows carry their HubSpot record id (`crmRef`) and import source. WB2-023 / ROW-4 verified against a real account for the first time. The test workbooks were deleted afterwards |
| **HubSpot companies** | **Was broken, now fixed** (below) |
| **Salesforce** | **Not built.** There is no Salesforce adapter; `crm-sources` reports `not_available`, which is honest. It needs a Salesforce connected app before any code can be written (ROW-4, ACT-3) |
| **Google Sheets** | **Blocked on credentials, reported honestly.** `GET /google-sheets/connection` answers `configured: false`: the server has no Google OAuth app, so nobody can connect. The card says "Google Sheets isn't set up on this server" and hides Connect. Nothing to fix in code (ROW-6, SEC-7) |
| Enrichment providers | None connected in that workspace; runs are gated anyway (§2) |

### The HubSpot company bug

`crm-sources` offered `["contact", "company"]`, but asking for companies answered `CRM_SCOPE_MISSING`: *"Reconnect HubSpot in Settings and grant it, then try again."*

**Reconnecting could never have worked.** The server asks HubSpot for `crm.objects.companies.read` only when `HUBSPOT_COMPANY_SCOPES=true`, and that setting was not wired into the deploy at all, so it could never be true. Anyone following the message would have reconnected forever.

Fixed:

- Objects the server cannot read are no longer offered. `listCrmSources` and the object route now ask what this server can actually import, not what the adapter could in principle.
- The refusal becomes `CRM_OBJECT_UNAVAILABLE` 422, *"Importing companies from HubSpot isn't available yet"* — no advice that cannot help.
- The honest "Reconnect HubSpot" message stays for the case where it is true: the server asked and the portal declined the optional scope.
- `HUBSPOT_COMPANY_SCOPES` and `HUBSPOT_COMPANY_WRITE_SCOPES` are now GitHub environment variables, reaching the API only when exactly `true`. **Set them only after the HubSpot app lists those optional scopes**, or HubSpot refuses every connection.

## 5. What is NOT verified

- The changes in §3 and §4 are checked locally and in a local browser, **not on the live site**: they are not merged and not deployed.
- The changes in §3 and §4 are **not merged and not deployed**.
- Provider keys, Google Sheets credentials, and real email delivery on the server.
- No privacy, security or release approval is recorded for the deletion behaviour or the Google scope; the release runbook still records the rollout as blocked.

## 6. Audit against the PRD and the task list

The requirement-by-requirement audit is `workbooks-v2-prd-completion.md`, re-checked today. What changed since it was written:

| Requirement | Was | Now |
|---|---|---|
| WB2-012 / WB2-013 deleting rows and columns | API only, no way to reach it | **Complete** in the app, with tests |
| WB-2 / WB2-014 a member who may run | Owner and Admin only, against the PRD | **Complete**: granted per member by an Owner or Admin |
| ROW-4 / WB2-023 HubSpot | Built, never tried on a real account | **Contacts verified live.** Companies need the HubSpot app to list the optional scopes |
| WB2-002 feature switch | On per workspace | Every workspace, unless blocked |
| RUN-1 to RUN-7 running columns | Blocked | **Still blocked in production**, now by one documented setting with the switch wired and both sides tested |
| UX-1 copy | "Workbooks V2 (beta)" shown | Customer-facing names cleaned |
| §10 performance | Targets missed at 100,000 rows | Unchanged. Met at 10,000 rows, which is the limit a workspace has without its own grant |

Everything else in that report stands, including the items blocked on people rather than code: the billing review (RUN-7, §10 billing), privacy and security approval for deletion during an import (SEC-8), the Google scope (SEC-7), the find-rate comparison (WB2-113), the usability sessions (WB2-114) and the rollout gates (WB2-116).
