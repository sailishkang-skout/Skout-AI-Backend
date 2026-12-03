# WB2-102: retirement gate, verification (2 December 2026)

Written for: reviewers and the release owner. Local only. **No removal was performed, and none is implemented.**

**Verdict: gate fixed and tested; the task is not complete** until retention is approved, the GA date is set at GA, and the review is signed.

## Acceptance (MIG-4)
Old routes stay read-only until all archived workbooks are converted or 6 months have passed, then are removed.

## Already there (#342)
Gate (GA date reached, and all converted or six months), recorded approval tied to the GA date, command that removes nothing. Approval is stricter than MIG-4.

## Changed
| Found | Fix |
|---|---|
| A converted workbook still counted after V2 was switched off and the old one was in use again | counts only while V2 is on |
| It still counted after the old workbook was run or changed again | counts only if nothing happened since |
| A blocked removal left no record | audited with its reason |
| No way to set the GA date through deployment configuration | `-c workbooksV2GaDate=`; unset by default |

## Files
`services/legacy-workbook-retirement.service.ts`, `infra/lib/config/workbooks-v2.ts` (new), `infra/lib/stacks/compute-stack.ts`, `docs/ops/legacy-workbooks-removal-runbook.md` (new).

## Gate results
| Case | Result |
|---|---|
| No GA date | blocked, `ga_date_not_set`; approval refused and recorded |
| Before GA | blocked, `before_ga`; approval refused |
| After GA, unconverted workbooks | blocked, `unconverted_workbooks_remain`; approval refused |
| All converted | eligible (test, in a rolled-back transaction) |
| Six months after GA | eligible, `six_months_passed` |
| Eligible, no approval | `assertRetirementApproved` throws, recorded |
| Approval for another GA date | refused |
| Unauthorised users | no HTTP route exists; needs the command with database access. The approver name is not authenticated |
| CDK synth: no date / valid / `2027-02-30` | variable absent / present / synth fails |

The command rows above were run with the built command against a local database; "removed" was false every time.

## Rollout safety
Runs cannot start where `NODE_ENV` is `production`: `workbookCreditHolds` returns nothing until the shared reservation system supports workbooks (`docs/api/workbooks-v2-billing.md`). **Production rollout stays blocked.** Switching V2 on there is now refused for workspaces with old workbooks. No switch was changed anywhere outside local test databases.

## 100k, browser, staging
Not applicable to the gate; see WB2-100 and WB2-101. Staging: not run.

## Erasure and retention
Retention is proposed in the runbook and not approved.

## Needed from others
Retention and legal approval; named approver process; GA date; shared billing reservations; architecture review (ADR 0023).
