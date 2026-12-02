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

## Review notes
Prepared for the reviewer; they are not a sign-off.

| Question | Answer |
|---|---|
| Canonical entities reused | Workspace, membership and roles (`workspaces`, `workspace_members`, `getMemberPermissions`); workbooks, rows, columns and cells; `notifications`; the audit log through the workbook activity service; entitlements. Nothing from `evidence_ledger` or `identity.ts` is copied into the table. Erasure finds people with the existing erasure subject rules. |
| Why `workbook_exports` | A background export outlives its request: progress, cancellation, retries, requester-only access and expiry need a durable row that points at the stored file. No existing table holds a file's key, its requester and its download window. |
| Permissions and tenancy | `enrichment:capture` and the `workbooks_v2` switch on every route and again in the worker; every read joins the workbook in the caller's workspace and filters on the requester. Anyone else gets 404. No signed storage link exists: downloads stream through the API. |
| Audit without values | Records hold export id, scope, column ids, row count and outcome. Never cell values or filter text. |
| File protection and erasure | Key built from ids; bucket blocks public access, is encrypted and requires TLS. The key is recorded before the file is written. Erasure refuses downloads, then deletes every version. |

Open for the reviewer, besides the questions below: the bucket has no `NoncurrentVersionExpiration` rule, so versions left by anything that deletes without purging (list exports, import files) are kept indefinitely in versioned environments. Adding one changes retention and needs a decision. That bucket definition is for AWS, which is shut off; on the Cloud Storage staging bucket the open item is soft delete (see `docs/ops/workbooks-v2-exports-staging-verification.md`).

## Questions for the reviewer
1. Is request-and-progress state of its own acceptable, or should it move onto a shared async-job table?
2. Is "remove on erasure, delete after 7 days, every version deleted by the application" enough retention for a copy of personal data?

## Decision
Not made. No schema change is made to satisfy the review.
