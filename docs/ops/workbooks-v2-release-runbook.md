# Workbooks V2 release runbook (WB2-116)

Written for: the release owner, the engineers who enable workspaces, and whoever signs off each stage.

**Nothing in this document records that a stage has happened.** Every approval, date and result below is blank until a named person fills it in with evidence. The code and documents that ship with it do not enable V2 for anyone.

## Where things stand (2026-12-02)

| Stage | State |
|---|---|
| Internal | Not started. The switch is off everywhere. |
| Beta | **Blocked**: gates B5, B6 and B8 below are not met. |
| GA | **Blocked**: G1, G2, G3 not met; G4 depends on #343 merging. |

## How access works

- Switch: entitlement `feature.workbooks_v2`, one workspace at a time. **Off unless a row says `true`.** Details: `docs/ops/workbooks-v2-flag.md`.
- Turn on or off (COPS write permission and an `Idempotency-Key`; audited as `access.features_changed`):

  ```
  PUT /api/v1/cops/workspaces/:workspaceId/features
  { "features": { "workbooks_v2": true } }      # false to switch off
  ```

- In production, switching on is refused (409) for a workspace that has old workbooks, while new runs cannot start there (B8). `accept_old_workbooks_read_only: true` overrides it: for test workspaces only.
- Effect: that process at once, others within 30 seconds. Customers cannot grant it to themselves; approving an early-access request never turns it on.
- Off means: `/api/v1/workbooks-v2/*` answers `403 feature_disabled` (archive and conversion included), the sidebar entry is hidden, and the existing Workbooks are writable again. Off also deletes nothing: switching back on shows the same workbooks (tested: `workbooks-v2-flag.test.ts`, "rollback").
- Allowlist (who has it now):

  ```sql
  select w.id, w.name, e.updated_at from entitlements e join workspaces w on w.id = e.workspace_id
  where e.key = 'feature.workbooks_v2' and e.value = 'true'::jsonb order by e.updated_at;
  ```

## Release gates and evidence

Evidence below is what has been measured. "Not met" is not a failure of the work done; it is a statement that the gate cannot be signed. Do not change a status without the evidence.

### Before Beta: every gate must pass

| # | Gate | Status | Evidence |
|---|---|---|---|
| B1 | Tenant isolation suite green (WB2-015) | **Met** | `workbook-v2-tenant-isolation.test.ts` passes (2026-12-02, with 11 other gate suites: 1,177 tests, 0 failed). Re-run on the release build. |
| B2 | No Skout-managed provider names reach the browser (WB2-045) | **Met** | Backend route scan and findings tests (`workbook-security-scan`, `workbook-security-findings`), waterfall tests; frontend `provider-names.test.ts`. |
| B3 | No double charges, including after worker crashes (WB2-050, 052) | **Met in tests; not on real billing** | Engine and billing tests; a 187 s load run replaced a worker mid-run: 6,587 charges for 6,587 distinct cells, reconciliation 0 findings. All against the non-production credit stand-in, see B8. |
| B4 | Misses, errors, skipped rows and cached reuse cost zero | **Met in tests** | Engine tests and reconciliation checks (`charge_for_unbillable_outcome`, `charge_for_cached_value`) find none. |
| B5 | Cost preview maximum equals the amount reserved | **Not met on real billing** | Test "reserves, chunk by chunk, exactly the maximum the preview showed" passes, but only against the stand-in holds. See B8. |
| B6 | 100k-row grid, import and export meet PRD targets (WB2-110) | **Not met** | Single user: all met. Under three columns plus five users on a production-sized database (2 CPUs): window p95 457–926 ms (target 300), sort/filter/search 2.2–9.9 s (1.5), largest request 3.5–6.7 s (1.5). 60 FPS not measured. `docs/reports/workbooks-v2-performance.md`. Export start (5 s) is not shown to be met either: the report first marked it a pass from rows produced inside the server; the whole file was ready 7.5–17 s after the click under load (4.9–5.6 s in a later quiet check), before email. |
| B7 | Formula sandbox and CSV injection protections tested (WB2-061, 091) | **Met** | `workbook-security-findings` (formula limits), exports tests (formula-leading values written as text). |
| B8 | Enrichment runs possible in production | **Not met** | `workbookCreditHolds` returns nothing in production until the shared billing team's reservation system supports workbooks; runs cannot start there (`RUNS_UNAVAILABLE`). Needs the shared billing team. Not something to replace here. |

### Before GA: every gate must pass

| # | Gate | Status | Evidence |
|---|---|---|---|
| G1 | Nightly reconciliation clean for 7 consecutive beta days (WB2-111) | **Not met** | Beta has not started. Read `workbook_reconciliation_open` daily; record each day below. |
| G2 | New waterfall find rate at least the old one, per field (WB2-113) | **Not met** | Real comparison not run. A simulated run showed email 2 points lower (pattern-guess fallback absent). `docs/reports/workbooks-v2-find-rate.md`. |
| G3 | Usability: 4 of 5 new users finish unaided within 5 minutes (WB2-114) | **Not met** | Not run. `docs/reports/workbooks-v2-usability-test.md`. |
| G4 | No open high or critical security finding (WB2-112) | **Met once #343 merges** | All High and Critical fixed with regression tests; Medium M4–M6 documented and open. `docs/security/workbooks-v2-security-review.md`. |
| G5 | Old workbooks archived and conversion works (WB2-100, 101) | **Met in tests** | `workbook-v2-archive.routes.test.ts`, legacy conversion tests. Needs a run on real archived data before GA. |

## Internal stage (Skout team only)

Owner: ____________ Approval: ____________ Date: ______

1. Enable for the internal workspace only (COPS call above). Record the call.
2. Run the main flow end to end as a person: CSV → Find work email → cost preview → run → inspect → export. Record who, when, result.
3. Repeat on a 100,000-row workbook; record import time, grid feel, export time and any error.
4. Check billing (ledger entries match run totals), permissions (a member cannot run; a viewer cannot edit) and the metrics page.
5. Write down every unresolved issue. Do not proceed to Beta because the switch works: proceed only when the Before Beta gates are met.

## Beta stage (5 to 10 customers)

Selection: customers who use the old workbooks or enrichment. For each, record customer, workspace id, reason, who approved, date, and that they were told V2 is in beta. **Do not enable a workspace without that approval written here.**

| Workspace | Customer | Approved by | Enabled on | Enabled by | Feedback / issues |
|---|---|---|---|---|---|
| | | | | | |

Enable one at a time, a day or more apart, checking the metrics and reconciliation before the next. Keep the COPS call per workspace in the record; the audit log (`access.features_changed`) is the system record.

## Monitoring

Dashboards: the CustomerOps operations report and monitors (`docs/ops/gcp-monitoring.md`); metrics and responses in `docs/runbooks/workbooks-v2-operations.md`. Alert owner: ____________ (the on-call for CustomerOps unless named otherwise). Support issues and feedback: log each in the table above or the support tracker, tagged "workbooks-v2".

## Rollback

**Triggers: any one means switch V2 off for the affected workspaces (or all) at once, then investigate.**

- A critical security issue or any tenant-isolation failure.
- Incorrect billing: `workbook_reconciliation_open` ≥ 1, or any double or missing charge.
- A serious data-loss risk.
- Run failure rate critical (25%) or the queue stuck (30 minutes) with no cause found within an hour.

**Action:** `PUT …/features { "workbooks_v2": false }` per workspace (no deploy needed; effective within 30 seconds). Data is untouched and the old workbooks keep working. Tell the affected customers. Re-enable only with the fix verified and an approval recorded here. The switch stays available after GA.

## Customer communication and release notes

Draft only; not sent. Beta invite: what V2 is, that it is in beta, who to contact, that the old workbooks stay. Release notes: link the help guide (`/guides/workbooks-v2`), what changed (rows live in the workbook, per-column waterfalls, Data Credits charged only for found values), that old workbooks are archived and can be converted. Sender and date: ____________.

## GA

Approval (names, date): ____________ All Before GA gates met with evidence recorded above, and 7 consecutive clean reconciliation days:

| Day | Open mismatches | Checked by |
|---|---|---|
| | | |

At GA: set `WORKBOOKS_V2_GA_DATE` (starts the six months after which the old workbooks may be removed, WB2-102), switch V2 on by default through the same entitlement, and keep old workbooks in the Archived tab with "Convert to new workbook". Do not remove the switch.
