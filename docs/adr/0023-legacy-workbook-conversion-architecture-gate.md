# ADR 0023: The `workbook_legacy_conversions` table, archive erasure and retirement

## Status
**Proposed — architecture review requested, not given.** Required by WB2-100 to WB2-102; PR #342 was merged without it.

Reviewer: ____________  Decision (approve / changes needed): ________  Date: ________

## For review
| Subject | As built |
|---|---|
| `workbook_legacy_conversions` (migration 0193) | One row per old workbook: status, requester, the new workbook, progress, a plan (people ids, column mapping) and a report. Job state and a link; unique per old workbook. |
| Canonical data | Converted rows link to the same `prospect_id`; contacts and identities are read, not copied. Cell values are copies of values already stored for the old workbook. |
| Evidence | Old evidence ids are kept in server-only cell provenance. No new evidence is written. |
| Tenancy and RBAC | Every query is scoped by workspace; existing `enrichment:read` and `enrichment:capture`; V2 switch. |
| Erasure | Removes old-workbook data, AI-column evidence and membership of lists old runs used; blanks ids in run targets and plans; ordered against conversion by an advisory lock. |
| Retirement and rollback | A gate and a recorded approval; no removal code. `docs/ops/legacy-workbooks-removal-runbook.md`. |

## Questions for the reviewer
1. Is conversion state of its own acceptable, rather than a shared async-job table?
2. The plan keeps up to 100,000 prospect ids after completion. Should it be cleared once converted?
3. Is it right that erasure now deletes list membership (lists old runs used) and `workbook_ai_research` evidence?
4. Are the proposed retention periods in the runbook acceptable? (Also needs the data owner and legal.)

## Decision
Not made.
