# Old workbooks: archive, conversion and removal

WB2-100 to WB2-102; Workbooks PRD MIG-1 to MIG-4.

## When a workspace's old workbooks are archived

As soon as Workbooks V2 is switched on for it (entitlement `feature.workbooks_v2`). Other workspaces are unaffected. Switching it off makes the old workbooks writable again.

While archived:

- every old `/api/v1/workbooks` route that is not a `GET` answers `409 WORKBOOK_ARCHIVED`, naming **Convert to new workbook**; so does the assistant's `start_enrichment_run` tool;
- a run still queued or running is ended `partial` with `workbook_archived`, calling no provider for further rows;
- reading is unchanged. The old grid shows each person's **current** details, as it always has; past results are in the export.

## Routes

Under `/api/v1/workbooks-v2`, behind the same switch.

| Method and path | Permission | Success | Errors besides 401/403 |
|---|---|---|---|
| `GET /archive?page&pageSize` | `enrichment:read` | `200 { data: Archived[], total, page, pageSize }` | |
| `GET /archive/:legacyId` | `enrichment:read` | `200 { data: Archived }` | `404` |
| `GET /archive/:legacyId/export` | `enrichment:capture` | `200` CSV: a row for each person each run targeted | `404`; 10 a minute |
| `POST /archive/:legacyId/convert` | `enrichment:capture` | `202` started or retried; `200` the one there already is | `404`; `503 CONVERSION_UNAVAILABLE` |

```
Archived = { id, name, fields, runs, lastRunAt, createdAt, conversion: Conversion | null }
Conversion = { status: queued | processing | completed | failed, workbookId, totalRows, doneRows, error, notes[], excluded }
```

`workbookId` is set only when the new workbook is ready and not since deleted.

## What is stored in the old tables

| Table | Holds |
|---|---|
| `enrichment_workbooks` | Settings only: name, `fields`, email quality threshold, credit budget, status |
| `enrichment_workbook_runs` | Each run: its list, the targeted prospect ids, its enrichment batch, status |
| `enrichment_jobs`, `enrichment_results` | Each run's per-person field results (shared with other enrichment) |
| `workbook_column_definitions` | `derived` (`{{key}}` text template) and `ai_research` (prompt template) columns |
| `workbook_column_values` | Those columns' results per run and person |
| `prospect_activations` | Each person's current details |

An old workbook has no list of its own.

## Mapping

**Rows:** everyone any run targeted, then everyone else now on a list a run used; one row per person, linked to the same prospect, source `archive`.

| Old | New column | Cell |
|---|---|---|
| Name, title, company, domain, LinkedIn URL | Inputs | Current details; the company name found by a run wins |
| `company` | Company data (`company_data`) | industry, employeeCount → headcount, hqCity + hqCountry → location, revenueBand, linkedinUrl, description |
| annualRevenue, foundedDate | "(archived)" inputs, only if present | as stored |
| `email` (+ `validation`) | Work email (`find_email`), `mustBeValid` = had `validation` | address; verdict in `verification` |
| `validation` without `email` | Email input + Verify email | verdict |
| Email verdict | "Email status" input | verdict |
| `phone` | Phone (`find_phone`), no condition | number |
| `derived` | Formula `join`, empty separator, text and column parts | worked out by the formula engine |
| `ai_research` | AI column, text output, no web research; `{{key}}` → column reference | past answer |

**Which result:** for each person and field, the newest one that found something; otherwise how the newest attempt ended.

| Old outcome | Cell state |
|---|---|
| Found | `found`, found via `cache` |
| Email that failed "must be valid" | `not_found`, `quality_rule`, address kept |
| Miss | `not_found`, `no_match` |
| Skipped (old phone score gate) | `skipped`, `archived_skipped` |
| Error or failed job | `error`, `provider_error` |
| Column failed | `error`, `missing_inputs`, `ai_not_configured`, `ai_empty_response` or `column_failed` |
| Never run | empty |

**Kept as "(archived)" text** instead of being lost: a derived value the new join would show differently, including any past failure; a template that can't be a join (unknown key, more than 20 parts); a prompt that is empty or too long.

**Server-only metadata** (`internal_provenance`): old job and run ids, provider, retrieval time, the old credit charge, evidence id, raw company and phone data. Cells record 0 credits.

**Not carried over:** the email quality threshold and per-run budget (noted in the conversion report), run history as runs, and the activation results list (the list itself is untouched).

## Conversion guarantees

- Calls no provider or model, creates no run or hold, charges nothing.
- Reads the old tables only.
- One conversion per old workbook (unique index). Repeating the request returns it; a failed one carries on; deleting the new workbook allows a fresh one.
- The new workbook is hidden until complete. Rows are added 500 at a time with progress in the same transaction. Jobs try 3 times; a quiet one is queued again after 10 minutes.
- Fails, making nothing, if it needs more rows than the workspace limit or more than 200 columns.
- People with a completed erasure request are left out of conversions and exports. The old tables themselves are not cleared by erasure.
- Opted-out people are marked suppressed.
- Recorded in the audit log (entity `legacy_workbook`): requested, converted, failed, exported.

## Removal (WB2-102)

Nothing is removed by this change.

**Gate** (`retirementStatus`): `WORKBOOKS_V2_GA_DATE` (YYYY-MM-DD, UTC) is set and reached, **and either**
- every old workbook in every workspace has a completed conversion whose workbook still exists, **or**
- six calendar months have passed since that date (the same day six months on; the month's last day if there is none).

Before the GA date neither counts. A workspace that never had Workbooks V2 switched on can't convert, so its old workbooks hold the first condition shut until switched on.

```
pnpm --filter @skout/api legacy-workbooks:retirement                      # status and targets
pnpm --filter @skout/api legacy-workbooks:retirement -- --approve "Name"  # record approval; refused unless eligible
```

Approvals and refusals are audit records in the internal workspace (entity `legacy_workbook_retirement`). Whatever removes anything must call `assertRetirementApproved`, which checks the gate again and requires an approval for the current GA date.

**Eligible for removal then**
- Routes: all 16 under `/api/v1/workbooks` (`RETIREMENT_TARGETS.routes`), with their services, the legacy run worker and queue, and the assistant tool.
- Tables, in order: `workbook_column_values`, `workbook_column_definitions`, `enrichment_workbook_runs`, `enrichment_workbooks`.
- **Not** eligible: `enrichment_jobs`, `enrichment_results`, `enrichment_batches`, `evidence_ledger`, `lists`, `list_members`, `prospect_activations`, and everything `workbook_legacy_conversions` records.

**Before removing:** take a database snapshot (`scripts/rds-snapshot.sh`) and keep it for the existing retention period; export, or convert, what must stay accessible, because the archive and its export end when the tables go. How long that access must be preserved is a retention-policy decision still to be made by the owner.
