# Workbooks V2 security review

WB2-112; Workbooks PRD §8 (SEC-1 to SEC-11). Reviewed 2026-12-01 on the Workbooks branch stack: code reading, probe tests against a real database, and the automated scan below. It is an internal review, not an external penetration test.

## Result

| Severity | Found | Fixed | Open |
|---|--:|--:|--:|
| Critical | 0 | 0 | 0 |
| High | 3 | 3 | 0 |
| Medium | 6 | 3 | 3 |
| Low | 3 | 3 | 0 |

## Update, 3 December 2026

| Id | Now | Evidence |
|---|---|---|
| M4 | **Open**: product and security decision | `workbooks-v2-sheets-scope-decision.md` |
| M5 | **Fixed, behaviour change to approve**: starting, resuming and re-running old runs, and the assistant's tool, need `enrichment.run` (WB-2) | findings "lets a member without the run permission" |
| M6 | **Fixed for data subject erasure**: CSV, Sheets and CRM imports under way leave out anyone erased since they were confirmed. **Open** for enrichment's "Delete person", which records no erasure request | imports "a person erased while an import is under way" |

## Update, 4 December 2026

| Id | Now | Evidence |
|---|---|---|
| M4 | **Open**: awaiting the security owner's confirmation of `spreadsheets.readonly` | `workbooks-v2-sheets-scope-decision.md` |
| M6 | **Addressed for "Delete person"**, keeping nothing about them: imports under way that could add them back are ended. Also fixed: a list or Search addition could add back someone erased just after it read them. **Awaiting privacy and security approval** | `workbooks-v2-deletion-during-import.md` |

Dependency audit: **does not pass** (`workbooks-v2-dependency-audit.md`). Infrastructure: configuration read only (`workbooks-v2-infrastructure-review.md`). External penetration test: **not done**.

## Checklist

| Requirement | Verdict | Evidence (test files in `apps/api/src`) |
|---|---|---|
| SEC-1 workspace isolation | Met after F1 | `workbook-v2-tenant-isolation`, `workbook-v2-permissions`, `workbook-security-scan` (other workspace, no permission, anonymous) |
| SEC-2 own-key credentials | Met | `workbook-v2-waterfall`, `routes/enrichment-provider.routes`, scan (planted `encrypted_api_key` never returned). Encrypted with the existing credential store; audit records name the provider only |
| SEC-3 managed provider names | Met | `workbook-v2-waterfall`, `workbook-v2-runs.engine`, scan (every GET, rows query and live changes against all managed names and server-only fields) |
| SEC-4 CSV upload safety | Met | `workbook-import-csv`, `workbook-v2-imports` (size and row limits, content type, malformed input, file removal) |
| SEC-5 inbound webhook | Met | `workbook-v2-webhook.routes`, `workbook-v2-webhook.logs`, scan (wrong and missing token) |
| SEC-6 outbound SSRF | Met | `webhook-url-guard`, `guarded-post`, `workbook-v2-webhook-action` (private and mapped addresses, DNS rebinding, redirects not followed) |
| SEC-7 Google Sheets scope | **Partly met** (M4) | `workbook-v2-sheets`; token revocable from Settings |
| SEC-8 suppression and erasure | Met after F2, M1, M2, except as noted | `workbook-v2-suppression`, `workbook-security-findings` |
| SEC-9 CSV export injection | Met | `workbook-import-csv`, `workbook-v2-exports` |
| SEC-10 formula sandbox | Met after F3 | `packages/shared/src/workbook-formula.test.ts`, `workbook-security-findings` |
| SEC-11 audit log | Met after M3, L3 | `workbook-v2-activity`, `workbook-v2-exports`, `workbook-v2-webhook`, `workbook-security-findings` |

## Findings

### High (all fixed)

| Id | Finding | Impact | Fix | Regression test |
|---|---|---|---|---|
| F1 | Old `/workbooks` routes checked no permission; the assistant's run tool checked none either | A member whose role has no enrichment access could create, edit, activate and run old workbooks, spending credits, and read results | Reads need `enrichment:read`, every change and run `enrichment:capture`, on the routes and in the assistant tool | scan "no permission"; findings "assistant" |
| F2 | An erasure did not touch old workbooks | Name, email and AI text of an erased person stayed visible in old grids | Erasure removes their results, run targets and column values (including text quoting their address) | findings "erases a person" |
| F3 | A formula pattern could be written to take its full step limit on every row (about 8 ms a cell), computed 2,000 cells at a time without a break | Any editor could stall the API process for all customers | Formula work yields every 25 ms; pattern formulas have a 20 s budget per change, after which cells say the pattern takes too long | findings "keeps answering others" |

### Medium

| Id | Finding | Status |
|---|---|---|
| M1 | Erasure left a person's address in the stored results of unfinished or cancelled runs | Fixed |
| M2 | Erasure left already generated export files, for up to 7 days | Fixed: files naming the person are removed. Older object versions in versioned buckets remain until the bucket expires them |
| M3 | Old-workbook changes and runs were not audited | Fixed |
| M4 | Google Sheets asks for `spreadsheets.readonly` (every sheet the person can read), not only the chosen file as SEC-7 says | **Open.** Chosen by the product owner in WB2-025 for the paste-a-link flow. Remediation: `drive.file` with the Google file picker; needs a frontend change and Google review. Impact: a stolen token could read any of that person's sheets |
| M5 | Old workbooks can be run by anyone with `enrichment:capture` (members); new workbook runs need `enrichment.run` (owners, admins) | **Open.** Not tightened here so members keep what they could do before. Ends when a workspace's old workbooks are archived. Remediation: require `enrichment.run` on old run and activate routes, if agreed |
| M6 | An import already confirmed and still running when a person is erased still adds their line (marked suppressed) | **Open** (existing, documented behaviour). Impact: their data reappears in one workbook; nothing runs for it. Remediation: check each line against erased addresses while importing |

### Low (all fixed)

| Id | Finding |
|---|---|
| L1 | Malformed ids on old routes answered 500 (now 404) |
| L2 | Starting or resuming an old run hung while the queue was down (now 503, run ended or left paused) |
| L3 | Pausing and resuming a run were not audited |

## Automated scan

`pnpm --filter @skout/api security:workbooks` (needs a migrated throwaway database). It runs `routes/workbook-security-scan.test.ts` and the workbook security suites above. The scan discovers routes from the running app, so new ones are covered without being listed.

Last run: 93 routes; 96 anonymous requests, 107 without permission, 184 against another workspace, 41 checked for server-only output, 824 with hostile ids or bodies; no failures. Removing the new permission check makes the scan fail.

## Remaining risks and limits

- Provider-name checks use planted data; a new field that carried a real provider's reply would need its own test data.
- Not done: external penetration test, dependency vulnerability audit, review of deployed infrastructure settings, a live Google, CRM or provider account.
- Old tables beyond workbooks (general enrichment records) are covered by the existing erasure runbook, not by this change.
