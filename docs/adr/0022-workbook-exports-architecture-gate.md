# ADR 0022: The `workbook_exports` table

## Status
**Proposed — architecture review requested, not given.** Open blocker for WB2-078. Author: open (raised by PR #339, §1 architecture gate).

Reviewer: ____________  Decision (approve / changes needed): ________  Date: ________

## Context
`workbook_exports` (migration 0192) holds one row per export request: workbook, requester, status, delivery, the request (scope, column ids, filters), progress, stored file key and times.

- Tenancy: no workspace column; every read joins `workbooks`, and a person sees only their own exports.
- RBAC: the existing `enrichment:capture` permission and `workbooks_v2` switch, checked again before a background file is written and before its email.
- Audit: the existing workbook activity log; no cell values.
- It is job state and a pointer to a file. It copies no entity that `evidence_ledger`, tenancy or `identity.ts` model. The stored file is a copy of cell data, kept 7 days and removed on erasure.

## Questions for the reviewer
1. Is request-and-progress state of its own acceptable, or should it move onto a shared async-job table?
2. Is "remove on erasure, delete after 7 days, bucket lifecycle for old versions" enough retention for a copy of personal data?

## Decision
Not made. No schema change is made to satisfy the review.
