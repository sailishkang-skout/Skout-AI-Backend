# Workbooks V2: PRD completion (4 December 2026)

Written for: the product owner, engineering reviewers and the owners named below.

Sources: `workbook-prd.docx` and `workbook-tasks.docx` (read in full), backend `develop` 3af67f48, frontend `develop` e59afe3, the final audit (backend #384) and every open Workbooks pull request. Status words:

- **Complete**: built, and checked by tests and in a local browser run.
- **Not verified**: built, but missing a check that matters, such as a real provider or a deployment.
- **Partial**: part of the requirement is missing.
- **Blocked**: needs a person, a decision or access outside the code.
- **Fixed, not merged**: corrected in a pull request listed below.

**Everything is local.** Nothing was deployed or enabled for a workspace. No paid provider or real CRM was called; Pipedrive and HubSpot pushes were tested against stand-ins.

> **Read [`workbooks-v2-live-verification.md`](workbooks-v2-live-verification.md) first (10 December).** Workbooks is deployed to every workspace, deleting rows and columns now has a way to reach it, and the customer-facing "V2" and "beta" names are gone. Running a column that spends Data Credits is still refused in production until the billing owner switches it on.

## Verification pass, 7 December

**Since this report was written**, backend #380, #381, #382, #384–#387 and #389 and frontend #208 and #210–#214 have been merged into `develop`. Sections 2 to 6 below describe 4 December; read "open" and "not merged" there accordingly. Nothing has been deployed: staging deploys fail on a missing secret (`API_KEY_ENCRYPTION_KEY`).

Status words: **Implemented**; **Locally tested** (automated tests, stand-ins for outside services); **Browser verified** (Chromium, local stack); **Real integration verified** (real outside service or deployment); **Approved**; **Blocked**. **No requirement below is Real integration verified or Approved.**

On `develop` 4cc7db3e, the export, import, Sheets, CRM, search-addition and run test files: 466 passed, 8 skipped (they need a search server).

| Requirement (task) | Status | Approval owner and evidence | Real integration evidence | Browser evidence | Remaining blocker |
|---|---|---|---|---|---|
| Google Sheets import, read-only (WB2-025, 112) | Implemented, Locally tested, **Blocked** | Security owner: none recorded | **None.** No Google credentials locally, and the staging deploy settings have none | Wording only, 4 December | Approval; Google client credentials; a test account |
| Delete a person during an import (WB2-027, 112) | Implemented, Locally tested, Browser verified (4 December), **Blocked** | Privacy and security owners: none recorded. The code is already merged | Not applicable | 4 December | Approval, or an approved alternative |
| Export accepted within 5 s (WB2-090, 078) | Implemented, Locally tested, Browser verified | Product: not confirmed | None: no deployed queue or storage, no inbox | Keyboard export of 12,000 rows: queued, preparing, ready, emailed to a local mail catcher | Product to confirm meaning and conditions; whether small searched exports count ([performance](workbooks-v2-performance.md)) |
| Run-finished email (WB2-056) | Implemented, Locally tested, Browser verified | Product: 10-minute rule not confirmed | None. Sent over SMTP to a **local catcher**: one by default, none when off, one when on again, one for a cancelled run, none again after a restart (start times were moved back to pass 10 minutes) | The email's link opens that workbook with its runs panel | Product; a real mail service. Nothing marks a run `failed` today |
| Export on small screens and by keyboard (WB2-081, 078) | Implemented, Locally tested, Browser verified; keyboard fix **not merged** | None needed | Not applicable | 1280, 1024, 768, 375, 320 px: no overflow, no control off screen; axe: no violations; accessible names and roles recorded | **No screen reader and no physical device was used** |
| Same person never charged twice (WB2-046) | Implemented, Locally tested; speed fix **not merged** | Review needed | Not applicable | Not applicable | Merge the fix **before any deploy**: without it, run starts take minutes |
| Performance (WB2-110) | **Blocked**: targets missed | Capacity and search index: undecided | None: no production-like environment | Not repeated | See [performance](workbooks-v2-performance.md) |

**Found and fixed in this pass, not merged:**
- Run starts took 226–304 s on 100,000 rows (introduced by #386); with the fix, 16–23 s.
- The shared dialog said it was modal but did not hold the keyboard: with the export window open, 27 of 40 Tab presses went to controls behind it, and closing it did not return focus. The fix applies to every dialog in the web app.

Decision requests, ready to send, were written for the Sheets scope, deletion, export timing and run emails.

## Update, later on 4 December: six business decisions

Rows marked **(decisions)** below were revised after the product owner decided six open points. What changed, the evidence and what still needs approval: [`workbooks-v2-business-decisions.md`](workbooks-v2-business-decisions.md). Nothing was deployed; none of it is verified against a real outside service.

## 1. What changed in this pass

| Gap | Root cause | Fix | Where |
|---|---|---|---|
| WF-9 / WB2-046: the same person imported again was charged again | Reuse looked values up only for rows linked to a Skout prospect, in the preview and in the run | Unlinked rows reuse earlier cells for the same person: same LinkedIn profile, or same full name at the same company domain. Verdicts and company values match on the question asked. Never across workspaces | `workbook-reuse.service.ts`, `workbook-run-planner.ts`, `workbook-run-engine.ts` |
| WB2-074 / ACT-2: Add to list couldn't use found emails (110 of 110 rows skipped in the audit) | Identity columns were guessed only from imported input columns, and the form had no picker | The workbook's one Find work email column is the default email. The form has email, LinkedIn URL, name and domain pickers, and refuses to save without an email or LinkedIn URL | `workbook-actions.service.ts`; frontend `action-form.tsx` |
| WF-7 / WB2-048: "Seniority is VP or above" (the PRD's own example) couldn't be expressed | The condition model had only text, number and date comparisons | New rule `seniority_at_least` over a fixed ladder (entry, senior, manager, director, VP, C-level), with common words such as "Vice President" and "Founder" | shared `workbook-formula.ts` and its vectors (both repos), column validation, condition builder |
| ROW-4, ACT-3 / WB2-023, 064, 073: Pipedrive missing | No connector had been built (an earlier decision kept HubSpot only) | Import (people and organizations, all or one saved filter) and Push to CRM. Uses the workspace's own API token, saved and checked in Settings → Integrations, sent in a header only. People are matched by email and organizations by name | `pipedrive.client.ts`, `import-adapters/pipedrive.source.ts`, `workbook-crm-access.ts`, `workbook-crm-push.service.ts`; frontend push form, Add rows, integrations |

Each fix has a test that fails on the old code. Two existing tests expected re-imported people to be charged again; they now use new people, which keeps their purpose.

## 2. Pull requests

| PR | Contents | State |
|---|---|---|
| backend `fix/wb2-prd-gaps`, frontend `fix/wb2-prd-gaps` | Reuse, Add to list, seniority | Committed locally, not pushed |
| backend `feat/wb2-pipedrive`, frontend `feat/wb2-pipedrive` | Pipedrive | Committed locally, not pushed |
| backend #384, frontend #210 | Audit fixes: CRM-push activity (WB2-016); AI badge and doubled skip reason (WB2-077, 076) | Open. **Merge** |
| frontend #208 | Provider names in downloaded script (SEC-3, WB2-045, 070) | Open. **Merge** |
| backend #380 | Shared credit holds (RUN-7, WB2-030, 051, 052, 111) | Open. Needs the billing owner's review |
| backend #381, frontend #209 | Dependency advisories (WB2-112) | Open |
| backend #382 | Reconciliation catch-up (WB2-111) | Open |
| backend #385 | Run-row lock waits (WB2-110) | Open. **Hold**: one rerun didn't confirm its gain |

Merge order: #380 before #385. The shared formula engine must stay byte-identical in both repos, so merge the two `fix/wb2-prd-gaps` branches together.

## 3. PRD requirements

| ID | Status | Implementation and evidence (task) |
|---|---|---|
| WB-1 | Complete | List columns, create, rename, duplicate, delete, 30-day restore, archived tab; browser and route tests (011, 070) |
| WB-2 | Complete | Workspace-owned; `enrichment.run` for owners and admins only; members edit (014) |
| WB-3 | Complete | No draft state; old "Activate" removed from V2 (080) |
| WB-4 | Complete | 100,000 default, `workbooks.row_limit` entitlement per workspace (011) |
| WB-5 | Fixed, not merged | Rows, columns, runs, exports logged; CRM pushes only with #384 (016) |
| ROW-1 | Complete | 100k CSV in 30–69 s; mapping, preview, report (020) |
| ROW-2 | Complete | Lists, smart lists, Search "Add to workbook"; links kept (021) |
| ROW-3 | Complete | Paste and type, browser (022) |
| ROW-4 | Partial | HubSpot checked with a real account; **Pipedrive built here, stand-in only**; **Salesforce blocked** (023) |
| ROW-5 | Not verified | Saved Apollo lists and a search of saved contacts; Apollo's people database isn't offered (no emails without paid enrichment; earlier decision). No real import yet (024) |
| ROW-6 | Not verified | Import and "Pull new rows" against a stand-in; read-only scope, explained to the person; never tried against Google **(decisions)** (025) |
| ROW-7 | Complete | Token, 1,000-row and rate limits, nothing runs; browser (026) |
| ROW-8 | Complete | Email, LinkedIn, domain or none; counted (020) |
| ROW-9 | Complete | Source per row, filterable; Pipedrive added as a source here (028) |
| ROW-10 | Complete | Over 1,000 rows in the background with progress (020) |
| ROW-11 | Complete | Marked on import, skipped by every runnable column (027) |
| WF-1 | Complete | Per-column waterfall, managed order from CustomerOps config (040, 042, 044) |
| WF-2 | Fixed, not merged | API and live updates clean; a downloaded script still names managed providers until frontend #208 (045) |
| WF-3 | Not verified | Encrypted, test call on save; Kaspr and Cognism keys can't be tested; no key verified with a real provider (043) |
| WF-4 | Complete | Suggested mapping, "Needs input" (047) |
| WF-5 | Complete | Stop on first value passing the rule (044) |
| WF-6 | Complete | Max credits per row (075) |
| WF-7 | Complete | Picker with all/any groups; **"seniority at least" added here**; phone score gate removed (041, 048) |
| WF-8 | Fixed, not merged | States and side panel; AI badge showed internal codes until frontend #210 (077) |
| WF-9 | Fixed, not merged | **Extended here to rows not linked to a Skout person** (046) |
| AI-1 to AI-5 | Complete | Prompt picker, output types, web research, five templates, test on 3 rows without writing; real model checked 3 Dec (060) |
| AI-6 | Complete | AI allowance and premium counter, given back for unanswered rows (060) |
| FX-1 to FX-3 | Complete | Function menu, browser and server results byte-identical (shared vectors), sandboxed, pattern time limit (061) |
| FX-4 | Complete | Old derived columns convert to join formulas (`legacy-workbook-mapping.ts`, 101) |
| ACT-1 | Complete | Enrol; suppressed and enrolled skipped (062) |
| ACT-2 | Fixed, not merged | **Found emails now usable** (063, 074) |
| ACT-3 | Partial | HubSpot built (no real push yet); **Pipedrive built here, stand-in only**; **Salesforce blocked** (064) |
| ACT-4 | Not verified | SSRF checks on save and send; no real receiver; signing decisions unsigned (065) |
| ACT-5, ACT-6 | Complete | Manual, per-row results, free; exact confirmation over 100 rows (066) |
| RUN-1, RUN-2 | Complete | All, empty, failed, selected, first 10; preview with skips, maximum, typical, balance (053, 076) |
| RUN-3 | Complete | Partial run, or "Buy credits" (076) |
| RUN-4, RUN-5 | Complete | Background, pause, resume, cancel; dependent columns wait (050, 054) |
| RUN-6 | Complete | Confirm before replacing; charge only a new value (053) |
| RUN-7 | Blocked | Shared holds built in #380; billing owner review and approval pending (030, 051, 052) |
| RUN-8 | Complete | Workspace and member monthly limits, no screen (none was tasked) (033) |
| RUN-9 | Not verified | Email after 10 minutes, on by default, can now be turned off in Settings; notification and email link to the run; real delivery unverified **(decisions)** (056) |
| GRID-1 | Partial | Windowed grid; 60 FPS with one user; **window p95 misses 300 ms during an import**; combined-load browser not measured (071, 110) |
| GRID-2 | Partial | Server-side sort, filter, search work; **p95 misses 1.5 s under combined load** (072, 110) |
| GRID-3, GRID-4 | Complete | Keyboard, multi-select, TSV copy, paste, undo of 20; freeze, resize, reorder, hide, rename (071) |
| GRID-5, GRID-7 | Complete | Shared saved views; counts always visible (072) |
| GRID-6 | Complete | Live updates p95 0.5–0.8 s under load (055) |
| EXP-1 | Not verified | All, filtered, selected, chosen columns, emailed link; **accepted and queued within 5 s** locally; production storage, queue and email not verified **(decisions)** (090) |
| EXP-2 to EXP-4 | Complete | Injection prefix, actions, activity (078, 091) |
| BILL-1 | Complete | Only found values charged; **reuse now also for re-imported people** (046) |
| BILL-2 to BILL-5 | Complete | Shared wallet and resolver, own-key price, ledger references, provider cost per attempt (031, 032) |
| MIG-1 to MIG-3 | Complete | Read-only archive, convert in the background, no charge; no real archived data tried (100, 101) |
| MIG-4 | Blocked | Old routes read-only; removal needs a GA date and retention approval (102) |
| UX-1 to UX-5 | Complete | Copy pass, three starting points, four-step tour, three templates, actionable errors (079, 080) |
| UX-6 | Complete | View-only under 1280 px; export stays, confirmed and checked at 1280, 1024, 768, 375 and 320 px **(decisions)** (081) |
| SEC-1 | Complete | 904 isolation cases (015) |
| SEC-2 | Complete | Keys encrypted, never returned; Pipedrive token in a header only (043) |
| SEC-3 | Fixed, not merged | Frontend #208 (045) |
| SEC-4 to SEC-6 | Complete | Upload limits, hashed rotatable webhook token, SSRF at save and send (020, 026, 065) |
| SEC-7 | Blocked | Only `spreadsheets.readonly`; not limited to chosen files; awaiting the security owner **(decisions)** (025, 112) |
| SEC-8 | Blocked | "Delete person" now ends imports that could add the person back, keeping nothing about them; awaiting privacy and security approval **(decisions)** (027, 112) |
| SEC-9 to SEC-11 | Complete | Export injection, sandbox limits, audit of runs, exports, pushes, keys, tokens (091, 061, 016) |
| §10 performance | Partial | Import, live updates, per-row overhead and export acceptance met; window during import, sort/filter/search and largest request missed (110, #385) **(decisions)** |
| §10 billing, availability | Blocked | Zero double charges proven locally on shared holds (#380); production needs approval (111) |

## 4. Original tasks (WB2-001 to WB2-116)

The 70 tasks of `workbook-tasks.docx`. Unchanged rows keep the audit's evidence of 3 December.

| Task | Status | Evidence and what changed |
|---|---|---|
| WB2-001 Grid library spike | Complete and verified (locally) | Numbers and choice exist; the choice (Glide) is recorded in frontend #169, not in the comparison, which still says none is selected. Low-end hardware and screen readers untried. |
| WB2-002 `WORKBOOKS_V2` flag, per workspace | Complete and verified (locally) | Browser: off shows “not on your plan” and the old page; API 403; on shows V2. |
| WB2-003 100k-row storage spike | Complete and verified (locally) | Decision and measurements written; fresh migrate gives `workbook_cells` partitioned by hash(workbook_id), 64 parts. |
| WB2-010 Migrations and schema | Complete and verified (locally) | All 221 journalled migrations apply on a fresh database and re-run cleanly; old tables kept; tests pass. |
| WB2-011 Workbook CRUD, 30-day restore, row limit | Complete and verified (locally) | Route tests; browser create, duplicate with rows, delete, restore. Rename and row limit by tests. |
| WB2-012 Rows API; 200-row window under 300 ms at 100k | Complete and verified (locally) | Single-user benchmark 34/34 (2 DB CPUs, 3 Dec). Fails under combined load: see 110. |
| WB2-013 Columns API with per-type config | Complete and verified (locally) | Route tests; browser add, rename, freeze, move, hide. |
| WB2-014 `enrichment.run` permission | Complete and verified (locally) | Browser as a member: no Run button, run API 403, cell edit 200. Only owners and admins can hold it. |
| WB2-015 Tenant isolation suite | Complete and verified (locally) | 904 cases pass, including one that fails for any route without a case. Browser and API: other workspace gets not found. |
| WB2-016 Activity log: rows, columns, runs, exports, pushes | Implemented, not merged | The CRM-push activity fix is in backend #384 (open). Complete once merged. |
| WB2-020 CSV import: 100k, mapping, preview, report, dedupe | Complete and verified (locally) | 100k imports in 30–60 s locally. Browser: mapping suggested, 20-row preview, 110 added, 21 duplicates and 1 empty row reported, report downloads. |
| WB2-021 Rows from lists, smart lists, search; free reuse | Complete and verified (locally) | Tests include free copy of stored enrichment. Browser: 120 rows from a list, all linked. Smart lists and Search “Add to workbook” by tests only (no search index locally). |
| WB2-022 Paste and type | Complete and verified (locally) | Browser: pasted LinkedIn URLs made a typed column; typing in the empty row added a row. |
| WB2-023 HubSpot, Salesforce, Pipedrive import | Partially implemented | HubSpot: built, checked with a real account on 3 Dec. **Pipedrive: built here**, tested against a stand-in only. **Salesforce: blocked** on a Salesforce connected app. |
| WB2-024 Apollo import | Implemented, not sufficiently verified | No Apollo key could be saved until #377 (merged 3 Dec, **not deployed**). Importing real contacts, lists or searches never verified; “search” is saved contacts only. |
| WB2-025 Google Sheets import and pull new rows | Partially implemented | Tests against a stand-in. Only `spreadsheets.readonly` is requested, now explained in the app; **the security owner has not confirmed it**. Never tried against Google; deploy config names no Sheets credentials. **(decisions)** |
| WB2-026 Inbound webhook | Complete and verified (locally) | Browser token, then live local calls: row added 200, wrong token 401, 1,001 rows 413, rate limit 429, nothing run. |
| WB2-027 Suppression on import; runnable columns skip | Complete and verified (locally) | Suppression tests. The “Delete person” gap under SEC-8 is addressed, awaiting approval. **(decisions)** |
| WB2-028 Row source and filter | Complete and verified (locally) | Browser: source shown per row; filtering by webhook showed 1 of 121. |
| WB2-030 Shared billing review; replace the stub | Blocked | **Interface sign-off pending; the stub is still in use on `develop`.** #380 proposes real holds, switched off. |
| WB2-031 Workbook operations and own-key prices | Complete and verified (locally) | `api-pricing.workbook.test.ts` covers defaults, overrides and own-key prices. |
| WB2-032 Ledger references | Complete and verified (locally) | Billing and reconciliation tests. |
| WB2-033 Workspace and member monthly limits | Complete and verified (locally) | Tests. Set through the API only: **no screen** (none was tasked). |
| WB2-040 Per-column waterfall in PAL | Complete and verified (locally) | Engine tests (as the task asks). No provider serves LinkedIn profile or domain-from-name; those columns are no longer offered. **(decisions)** |
| WB2-041 Remove the phone score gate | Complete and verified (locally) | Test: a lead scoring 10 is looked up. |
| WB2-042 Managed waterfall order config | Complete and verified (locally) | Tests: audited, applies to new runs. Edited through the CustomerOps config API. |
| WB2-043 Own-key providers | Partially implemented | Browser: a bad Hunter key is refused clearly and not shown back. **Kaspr and Cognism keys can’t be tested**; no key verified against a real data provider. |
| WB2-044 Waterfall assembly | Complete and verified (locally) | Waterfall tests. |
| WB2-045 Provider name hiding | Partially implemented | API and live updates scanned clean. **Browser still downloads a script naming managed providers** (reproduced today; SEC-3, gate B2). Fix in #208. |
| WB2-046 30-day reuse | Fixed, not merged | **Fixed here:** rows typed or imported again for the same person (same LinkedIn profile, or same name at the same domain) now reuse what the workspace paid for within 30 days. Regression test fails on the old code. |
| WB2-047 Input mapping, “needs input” | Complete and verified (locally) | Tests; browser mapping suggestion and missing-input counts. |
| WB2-048 “Only run if” | Complete and verified (locally) | **Added here:** "Seniority is at least …" (PRD WF-7 example "VP or above"), in the shared engine, API and builder. Other operators unchanged. |
| WB2-050 Run jobs, pause/resume/cancel, crash recovery | Complete and verified (locally) | Test kills a worker process: no double charge (stand-in holds). Browser pause (no progress while paused), resume, cancel. Provider rate limit default is a placeholder. |
| WB2-051 Cost preview; maximum equals reservation | Blocked | Matches on the stand-in only. No reservation exists in production (gate B5). |
| WB2-052 Reserve, commit, release per chunk | Blocked | Scenarios pass on the stand-in. RUN-7 needs the shared system (gate B3). |
| WB2-053 Run scopes | Complete and verified (locally) | Tests; browser first 10, all, failed, empty; confirmation before re-running filled cells. |
| WB2-054 Dependent columns | Complete and verified (locally) | Engine tests. Not exercised in the browser. |
| WB2-055 Live updates | Complete and verified (locally) | Tests; browser cells filled without reload; load p95 0.6–0.8 s. Server-sent events untried behind the deployed proxy (browser polls). |
| WB2-056 Run-finished notifications | Implemented, not sufficiently verified | Default on, off and on again in Settings (tests and browser); no duplicates (tests). Email delivery never verified. **(decisions)** |
| WB2-060 AI columns | Complete and verified (locally) | Tests; browser test-on-3 wrote nothing, run filled 10 cells, a malformed reply became an error. Real model and web research checked 3 Dec (one wrong answer). Web research allowance is 0 by default. |
| WB2-061 Formula engine | Complete and verified (locally) | Engine and test vectors are byte-identical in both repos; tests including the pattern time limit; browser formula computed without a run. |
| WB2-062 Add to sequence | Complete and verified (locally) | Tests; browser summary “Enrol N people…”, draft sequence refused with the reason. Rows without an email consent record are skipped; a successful enrolment was not run in the browser. |
| WB2-063 Add to Skout list | Complete and verified (locally) | Tests; browser added 120 people from an email column, free. Screen limit under 074. |
| WB2-064 Push to CRM | Partially implemented | HubSpot: built, no real push yet. **Pipedrive: built here**, stand-in only. **Salesforce: blocked** (no connection). |
| WB2-065 Send to webhook with SSRF protection | Implemented, not sufficiently verified | Browser: loopback, metadata and private addresses refused on save; DNS rechecks in tests. **No real external receiver**; signing, port and edit-right decisions unsigned. |
| WB2-066 Confirm actions over 100 rows | Complete and verified (locally) | Browser: exact summary, start blocked until ticked. |
| WB2-070 Workbooks list and archived tab | Partially implemented | Browser: all WB-1 columns, tabs, archive. Phase criterion unmet: **list and archive pages download the provider-naming script** (045). |
| WB2-071 Grid | Implemented, not sufficiently verified | Browser: edit and undo, copy as TSV, rename, freeze, move, hide, counts. 60 fps at 100k only on a laptop; **no beta environment**, which the phase criterion names. |
| WB2-072 Filter, sort, search, saved views | Complete and verified (locally) | Browser: filter, search, sort, save and reapply a view. |
| WB2-073 Add rows menu for all sources | Partially implemented | **Pipedrive added here** to Add rows. Salesforce shown as not available. |
| WB2-074 Add column menu with column picker | Complete and verified (locally) | Add to list uses found emails; the two columns nothing can fill are hidden and refused for new columns, existing ones kept (tests and browser). **(decisions)** |
| WB2-075 Column settings panel | Complete and verified (locally) | Tests; browser inputs, source order, stop rule, per-row maximum, condition builder. Own-key drag order by tests. |
| WB2-076 Run menu, preview, runs panel | Complete and verified (locally) | Browser: preview, short-balance choice (charged exactly 3 of 3), pause, resume, cancel. A skip reason shown twice is fixed in #210 (not merged). |
| WB2-077 Cell states and side panel | Partially implemented | Panel verified. **AI cells showed internal codes (`model_only`)** as their badge. Fixed in #210, not merged. |
| WB2-078 Export menu | Complete and verified (locally) | Browser: all rows, filtered rows, large emailed export. |
| WB2-079 Empty state, templates, tour | Complete and verified (locally) | Browser: three starting points, template with columns, tour dismissed (remembered per browser). |
| WB2-080 Copy pass | Complete and verified (locally) | Component tests; no old wording found in V2 sources; errors seen said what to do (except the unfillable columns, C7). |
| WB2-081 Small-screen notice | Complete and verified (locally) | Export under 1280 px confirmed; browser at 1280, 1024, 768, 375 and 320 px without overflow. **(decisions)** |
| WB2-090 Streaming export, emailed over 10k | Implemented, not sufficiently verified | Accepted and queued within 5 s locally; queue failure offers a retry. **Production storage, queue and email never verified.** **(decisions)** |
| WB2-091 CSV injection protection | Complete and verified (locally) | Tests; browser export: 6 of 6 formula-like values prefixed. |
| WB2-100 Read-only archive | Complete and verified (locally) | Browser: archived tab; old run and activate answer 409 naming Convert. |
| WB2-101 Convert to new workbook | Complete and verified (locally) | Fixture tests (rows, columns, results, no charge). Browser: rows and people carried, balance unchanged; results not shown (the local old run failed). No real archived data. |
| WB2-102 Removal plan | Blocked | Runbook and gate exist; **no removal code**; needs a GA date, six months or full conversion, and retention approval. |
| WB2-110 Load test meets PRD §10 | Partially implemented | **Targets missed** (blocker C3). |
| WB2-111 Nightly reconciliation of holds and charges | Blocked | Charges reconciled. **Holds can’t be checked on `develop`**; nightly run is missed on the server schedule (#380, #382 open). |
| WB2-112 Security review, scan, fix high and critical | Partially implemented | Review highs fixed. **`develop` audit: backend 6 high; frontend 3 critical, 9 high.** M4 awaits the security owner, M6 awaits privacy and security approval, M5 awaits approval; no penetration test. **(decisions)** |
| WB2-113 Find-rate comparison | Blocked | **No real run.** Needs provider keys, 1,000 authorised records, spend approval. Simulated run: new waterfall 2 points lower on email. |
| WB2-114 Usability test | Blocked | **0 of 5 sessions.** |
| WB2-115 Help page and video | Implemented, not sufficiently verified | Browser: page, skip link, 149 s video plays with captions. No human accuracy sign-off or screen-reader check. |
| WB2-116 Rollout internal → beta → GA | Blocked | No stage started; exit gates unmet. |

## 5. Still incomplete, and what each needs

| Requirement | What is missing | Needs | Owner |
|---|---|---|---|
| ROW-4, ACT-3 Salesforce | No connection to Salesforce exists | A Salesforce connected app (client id and secret) for OAuth, then an import source and push client like Pipedrive's | Salesforce admin; engineering |
| ROW-4, ACT-3 Pipedrive, HubSpot push | Never run against a real account | A test Pipedrive account and token; a HubSpot app sign-in and push on a test portal | Whoever holds those accounts |
| ROW-5 Apollo | Real import never run | An Apollo key with saved contacts, and #377 deployed | Release owner |
| ROW-6, SEC-7 Sheets | Scope not limited to chosen files; never tried on Google | Security owner to confirm `spreadsheets.readonly`; Sheets credentials in the deploy config | Security owner; infrastructure |
| WF-3 own keys | Kaspr and Cognism untestable; none checked on a real provider | Provider test keys | Product |
| SEC-8, M6 | Built, keeping nothing about the deleted person | Approval, or a specified minimal record and retention (`../security/workbooks-v2-deletion-during-import.md`) | Privacy and security owners |
| RUN-7 and §10 billing | Production holds off | Review and approve #380 | SahilPreet; interface review Sahil Sawal |
| RUN-9 email | Delivery untested; 10-minute rule kept | Real mail check; product to confirm the rule | Product; release owner |
| GRID-1, GRID-2, §10 | Combined-load targets missed | Text index decision; capacity decision; then re-measure on stable hardware | WB2-003 owners; infrastructure |
| EXP-1 5 s acceptance | Not measured on a deployed environment | Product to confirm the test conditions; re-measure after deployment | Product; release owner |
| MIG-4 | Removal of old routes | GA date, six months or full conversion; retention approval | Product; legal |
| WB2-113, 114, 115, 116 | Find-rate comparison, usability sessions, help sign-off, rollout | Keys, sample and spend approval; five participants; reviewers; gates | Product; release owner |

## 6. Verification

| Check | Result |
|---|---|
| New regression tests | Each fails on the old code: unlinked reuse; Add to list with a found email; seniority through the API; Pipedrive import (sources, references, no duplicates, filter paging, rejected token) and push (update, match, create once, nameless person, organizations, suppression, required fields, unwritable fields) |
| Backend, gap fixes | Run, action, billing and reconciliation suites: 173 passed. Full suite on commit: see the pull request |
| Backend, Pipedrive | CRM import, actions and Pipedrive suites: 130 passed. Full suite on commit: see the pull request |
| Frontend, gap fixes | Full suite on commit: 175 files, 1,645 tests passed. Type check and lint passed |
| Frontend, Pipedrive | Full suite: 175 files, 1,636 tests passed. Type check and lint passed |
| Shared formula engine | Byte-identical in both repos; 128 backend and 118 frontend vector tests pass |
| Not run | Any real provider, CRM or Google account; any deployment; a browser pass of the changed forms |

## Update, 11 December: document audit, unactionable instructions, and the beta row limit

A pass over `workbook-prd.docx` and `workbook-tasks.docx` against the code. Two agents covered WB2-050 to WB2-116; the
agent for **WB2-010 to WB2-048 died on a usage limit and produced nothing, so that range is not audited** and nothing
here claims it is. Every finding below was checked against the code by hand before it was acted on.

### Fixed

| Finding | Evidence | Fix |
|---|---|---|
| Decision **D9** promises "100,000+ rows per workbook"; the live cap was 10,000 | `getWorkspaceRowLimit` gave the open beta its own smaller limit, and `workbooksV2Access` returns `beta` for every workspace without the explicit `workbooks.v2` grant — so once the beta opened to everyone, nearly every workspace sat 10x under D9 | The beta limit is gone: every workspace gets the 100,000 default unless `workbooks.row_limit` says otherwise. New test asserts 100,000 for a beta-only workspace (fails with 10,000 on the old code) |
| Three CRM errors sent people to "Settings → CRM sync" | No such entry in `allNavGroups`; the page is Connections → Integrations | Messages name Settings → Integrations |
| The Sheets error sent people to "Settings → Google Sheets" | Not a nav entry either — only a subpage of Integrations (`nav-config.ts`) | "Check the Google Sheets connection in Settings → Integrations" |
| `CRM_PROVIDER_UNAVAILABLE` said "Choose HubSpot instead" | Drops Pipedrive, which works, and contradicted the API's own message, "HubSpot and Pipedrive are supported" | "Choose HubSpot or Pipedrive instead." |
| The HubSpot-company refusals this pass added reused `CRM_NOT_AVAILABLE` | That code's next step is "Ask a workspace owner to check the plan in Settings → Workspace", which is appended to the message — a plan change cannot help | Their own code, `CRM_OBJECT_UNAVAILABLE` 422, whose next step is "Choose contacts instead." A test asserts the message mentions neither the plan, the connection, nor Settings |
| Nothing stopped the next such message | — | A test reads the error module and fails if any message names a settings page absent from the nav. Verified: restoring "CRM sync" fails it |

### Verified and deliberately left alone

- **Salesforce in the `CRM_PROVIDERS` enum.** A push column naming Salesforce can be saved through the API. The UI never
  offers it and the run fails with a clear 422 naming the supported providers; the enum also parses stored configs, so
  narrowing it carries risk for no user-visible gain.
- **No screen to raise a monthly credit limit** (API only, WB2-033 tasked no screen). `CREDIT_LIMIT_REACHED` can only fire
  where someone already used that API: `assertWithinWorkbookLimits` skips any scope with no row (`limit === undefined`),
  so there is no default limit for a customer to hit unawares.
- **The SSE `/events` route has no caller.** No `EventSource` anywhere in the frontend; the grid polls. Dead code, not a
  defect a customer can see.

### Open, needing someone else

- **Nightly reconciliation may never have run.** `credit-reconciliation.worker.ts` schedules `15 3 * * *` — 03:15 UTC,
  08:45 IST — outside the hours the staging API was observed running. Whether the missed run fires late depends on the
  BullMQ delayed job surviving in Redis. **Not verified in production**, and the WB2-111 gate wants consecutive clean
  days. One check from an owner account settles it.
- **`WORKBOOKS_V2_GA_DATE` is never written by the Hetzner deploy.** `env.ts` reads it; only the AWS CDK config sets it,
  and that path is not what deploys this server — the same gap `WORKBOOK_CREDIT_HOLDS` had. MIG-4 stays blocked on it.
