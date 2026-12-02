# ADR 0021: Saved views, deleted workbooks and paste row ids use existing state

## Status
**Proposed — architecture review requested, not given.** Open blocker for WB2-070 to WB2-072. Author: open (raised by PR #338, §1 architecture gate).

Reviewer: ____________  Decision (approve / changes needed): ________  Date: ________

## Context
PR #338 adds an API over what already exists and no migration:

- Saved views are rows in the existing `workbook_views` table, per workbook, read and changed through the workbook's workspace.
- The deleted list reads `workbooks.deleted_at`; restore and the 30-day window are unchanged.
- Paste returns the ids of the `workbook_rows` it inserted.
- Permissions are the existing `enrichment:read` and `enrichment:capture`.

None of this is modelled by `evidence_ledger`, tenancy/RBAC tables or `identity.ts`.

## Questions for the reviewer
1. Is it right that views are shared by everyone in the workspace who can open the workbook, with no owner?
2. Is a workbook lock (not a unique index on the name) enough to keep view names unique? Every write to views goes through `workbook-views.service.ts` or column deletion, both under the lock. An index would need a migration.

## Decision
Not made. No table or constraint is added to satisfy the review.
