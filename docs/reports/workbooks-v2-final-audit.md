# Workbooks V2 final audit: the 70 original tasks

Written for: the release owner, the product owner and the engineering, billing and security reviewers. Audited 3 December 2026.

Sources: `workbook-prd.docx` and `workbook-tasks.docx` (25 November 2026), read in full. Code: backend `develop` 3af67f48, frontend `develop` e59afe3. Open pull requests are listed but **count for nothing until merged**. Nothing was deployed, no customer workspace was enabled, no provider credits were spent, and the browser work used a local stack with invented people.

## A. Executive summary

**Release decision: BLOCKED.** Not ready for internal testing, beta or GA (section E).

| Status | Tasks |
|---|--:|
| Original tasks | 70 |
| Complete | 43 |
| Partially complete | 13 |
| Blocked | 8 |
| Needs verification | 6 |
| Not started | 0 |

- Partially complete: 016, 023, 025, 043, 045, 046, 064, 070, 073, 074, 077, 110, 112.
- Blocked: 030, 051, 052, 102, 111, 113, 114, 116.
- Needs verification: 024, 056, 065, 071, 090, 115.

**How to read “Complete”.** The task’s own “Done when” (or, without one, its text and PRD requirements) has evidence from tests run today or a browser check, **locally**. It does not mean released: nothing here is verified on a deployed environment, and enrichment runs cannot start on one. The task list also sets one criterion for all of Phase 7 (component tests, smooth 100k grid **in the beta environment**, no managed provider name in the DOM or network). It is not met, because there is no beta environment and a provider name does reach the network. Applied strictly to every Phase 7 task, none of 070–081 would be complete and the total would be **36**. Architecture sign-offs (ADR 0020–0023) are not in the original criteria; they are listed as approvals (C12).

The most important gaps:

1. Enrichment runs cannot start in production: shared billing has no approved workbook holds (030, 051, 052, 111).
2. Managed provider names still reach the browser (045).
3. 100k performance targets are missed under load (110).
4. The deploy to the only environment is failing, so merged fixes are not live (section F).
5. Real find rates, usability, and several real integrations have never been tested (113, 114, 023–025, 064, 065, 090).

## B. Task matrix

Pull requests are merged unless marked open.

| Task ID | Requirement | Backend PR | Frontend PR | Status | Evidence, or what is missing |
|---|---|---|---|---|---|
| WB2-001 | Grid library spike | — | [#164][f164] | Complete | Numbers and choice exist; the choice (Glide) is recorded in frontend #169, not in the comparison, which still says none is selected. Low-end hardware and screen readers untried. |
| WB2-002 | `WORKBOOKS_V2` flag, per workspace | [#306][b306] | [#165][f165] | Complete | Browser: off shows “not on your plan” and the old page; API 403; on shows V2. |
| WB2-003 | 100k-row storage spike | [#307][b307] | — | Complete | Decision and measurements written; fresh migrate gives `workbook_cells` partitioned by hash(workbook_id), 64 parts. |
| WB2-010 | Migrations and schema | [#308][b308] | — | Complete | All 221 journalled migrations apply on a fresh database and re-run cleanly; old tables kept; tests pass. |
| WB2-011 | Workbook CRUD, 30-day restore, row limit | [#309][b309] | — | Complete | Route tests; browser create, duplicate with rows, delete, restore. Rename and row limit by tests. |
| WB2-012 | Rows API; 200-row window under 300 ms at 100k | [#311][b311] | — | Complete | Single-user benchmark 34/34 (2 DB CPUs, 3 Dec). Fails under combined load: see 110. |
| WB2-013 | Columns API with per-type config | [#315][b315] | — | Complete | Route tests; browser add, rename, freeze, move, hide. |
| WB2-014 | `enrichment.run` permission | [#316][b316] | [#166][f166] | Complete | Browser as a member: no Run button, run API 403, cell edit 200. Only owners and admins can hold it. |
| WB2-015 | Tenant isolation suite | [#317][b317] | — | Complete | 904 cases pass, including one that fails for any route without a case. Browser and API: other workspace gets not found. |
| WB2-016 | Activity log: rows, columns, runs, exports, pushes | [#318][b318], [#384][b384] (open) | — | **Partially complete** | **Pushes to CRM are never written to the activity feed** (the recorder is only called by its test). Fix with tests in #384, not merged. |
| WB2-020 | CSV import: 100k, mapping, preview, report, dedupe | [#319][b319] | [#167][f167] | Complete | 100k imports in 30–60 s locally. Browser: mapping suggested, 20-row preview, 110 added, 21 duplicates and 1 empty row reported, report downloads. |
| WB2-021 | Rows from lists, smart lists, search; free reuse | [#320][b320], [#321][b321] | [#168][f168] | Complete | Tests include free copy of stored enrichment. Browser: 120 rows from a list, all linked. Smart lists and Search “Add to workbook” by tests only (no search index locally). |
| WB2-022 | Paste and type | [#322][b322] | [#169][f169] | Complete | Browser: pasted LinkedIn URLs made a typed column; typing in the empty row added a row. |
| WB2-023 | HubSpot, Salesforce, Pipedrive import | [#323][b323] | [#170][f170] | **Partially complete** | **HubSpot only.** Salesforce and Pipedrive are not built (shown as unavailable). Real HubSpot contacts and companies imported on 3 Dec with a developer key; app sign-in untested. |
| WB2-024 | Apollo import | [#324][b324], [#377][b377] | [#171][f171] | **Needs verification** | No Apollo key could be saved until #377 (merged 3 Dec, **not deployed**). Importing real contacts, lists or searches never verified; “search” is saved contacts only. |
| WB2-025 | Google Sheets import and pull new rows | [#325][b325] | [#172][f172] | **Partially complete** | Tests against a stand-in. Scope is `spreadsheets.readonly`, wider than SEC-7 asks (decision open). Never tried against Google; deploy config names no Sheets credentials. |
| WB2-026 | Inbound webhook | [#326][b326] | [#173][f173] | Complete | Browser token, then live local calls: row added 200, wrong token 401, 1,001 rows 413, rate limit 429, nothing run. |
| WB2-027 | Suppression on import; runnable columns skip | [#327][b327] | [#174][f174] | Complete | Suppression tests (43). Erasure gap left under SEC-8 for the “Delete person” path (112). |
| WB2-028 | Row source and filter | [#331][b331] | [#181][f181] | Complete | Browser: source shown per row; filtering by webhook showed 1 of 121. |
| WB2-030 | Shared billing review; replace the stub | [#332][b332], [#380][b380] (open) | — | **Blocked** | **Interface sign-off pending; the stub is still in use on `develop`.** #380 proposes real holds, switched off. |
| WB2-031 | Workbook operations and own-key prices | [#332][b332] | — | Complete | `api-pricing.workbook.test.ts` covers defaults, overrides and own-key prices. |
| WB2-032 | Ledger references | [#332][b332] | — | Complete | Billing and reconciliation tests. |
| WB2-033 | Workspace and member monthly limits | [#332][b332] | — | Complete | Tests. Set through the API only: **no screen** (none was tasked). |
| WB2-040 | Per-column waterfall in PAL | [#332][b332] | — | Complete | Engine tests (as the task asks). **No provider serves LinkedIn profile or domain-from-name** (blocker C7). |
| WB2-041 | Remove the phone score gate | [#333][b333] | — | Complete | Test: a lead scoring 10 is looked up. |
| WB2-042 | Managed waterfall order config | [#333][b333] | — | Complete | Tests: audited, applies to new runs. Edited through the CustomerOps config API. |
| WB2-043 | Own-key providers | [#333][b333] | [#182][f182] | **Partially complete** | Browser: a bad Hunter key is refused clearly and not shown back. **Kaspr and Cognism keys can’t be tested**; no key verified against a real data provider. |
| WB2-044 | Waterfall assembly | [#333][b333] | — | Complete | Waterfall tests. |
| WB2-045 | Provider name hiding | [#333][b333] | [#208][f208] (open) | **Partially complete** | API and live updates scanned clean. **Browser still downloads a script naming managed providers** (reproduced today; SEC-3, gate B2). Fix in #208. |
| WB2-046 | 30-day reuse | [#334][b334] | — | **Partially complete** | Free reuse only for rows linked to a Skout person. Typed or imported rows for the same person are looked up and charged again, which WF-9 reads against. |
| WB2-047 | Input mapping, “needs input” | [#334][b334] | — | Complete | Tests; browser mapping suggestion and missing-input counts. |
| WB2-048 | “Only run if” | [#334][b334] | — | Complete | Tests; browser builder: preview skipped 109 of 110. No ranked comparison (“VP or above” means listing values). |
| WB2-050 | Run jobs, pause/resume/cancel, crash recovery | [#334][b334] | — | Complete | Test kills a worker process: no double charge (stand-in holds). Browser pause (no progress while paused), resume, cancel. Provider rate limit default is a placeholder. |
| WB2-051 | Cost preview; maximum equals reservation | [#334][b334], [#380][b380] (open) | — | **Blocked** | Matches on the stand-in only. No reservation exists in production (gate B5). |
| WB2-052 | Reserve, commit, release per chunk | [#335][b335], [#380][b380] (open) | — | **Blocked** | Scenarios pass on the stand-in. RUN-7 needs the shared system (gate B3). |
| WB2-053 | Run scopes | [#335][b335] | — | Complete | Tests; browser first 10, all, failed, empty; confirmation before re-running filled cells. |
| WB2-054 | Dependent columns | [#335][b335] | — | Complete | Engine tests. Not exercised in the browser. |
| WB2-055 | Live updates | [#335][b335] | [#183][f183] | Complete | Tests; browser cells filled without reload; load p95 0.6–0.8 s. Server-sent events untried behind the deployed proxy (browser polls). |
| WB2-056 | Run-finished notifications | [#335][b335] | — | **Needs verification** | In-app notification seen in the browser run. Email after 10 minutes only in tests; real delivery and the email-by-default choice unconfirmed. |
| WB2-060 | AI columns | [#336][b336], [#349][b349] | — | Complete | Tests; browser test-on-3 wrote nothing, run filled 10 cells, a malformed reply became an error. Real model and web research checked 3 Dec (one wrong answer). Web research allowance is 0 by default. |
| WB2-061 | Formula engine | [#336][b336] | [#184][f184] | Complete | Engine and test vectors are byte-identical in both repos; tests including the pattern time limit; browser formula computed without a run. |
| WB2-062 | Add to sequence | [#336][b336] | — | Complete | Tests; browser summary “Enrol N people…”, draft sequence refused with the reason. Rows without an email consent record are skipped; a successful enrolment was not run in the browser. |
| WB2-063 | Add to Skout list | [#336][b336] | — | Complete | Tests; browser added 120 people from an email column, free. Screen limit under 074. |
| WB2-064 | Push to CRM | [#336][b336] | — | **Partially complete** | **HubSpot only.** No real push. Browser shows the connect message. |
| WB2-065 | Send to webhook with SSRF protection | [#337][b337], [#350][b350] | [#191][f191] | **Needs verification** | Browser: loopback, metadata and private addresses refused on save; DNS rechecks in tests. **No real external receiver**; signing, port and edit-right decisions unsigned. |
| WB2-066 | Confirm actions over 100 rows | [#337][b337], [#350][b350] | [#191][f191] | Complete | Browser: exact summary, start blocked until ticked. |
| WB2-070 | Workbooks list and archived tab | [#338][b338], [#351][b351] | [#185][f185], [#192][f192] | **Partially complete** | Browser: all WB-1 columns, tabs, archive. Phase criterion unmet: **list and archive pages download the provider-naming script** (045). |
| WB2-071 | Grid | [#338][b338], [#351][b351] | [#185][f185] | **Needs verification** | Browser: edit and undo, copy as TSV, rename, freeze, move, hide, counts. 60 fps at 100k only on a laptop; **no beta environment**, which the phase criterion names. |
| WB2-072 | Filter, sort, search, saved views | [#338][b338], [#351][b351] | [#185][f185] | Complete | Browser: filter, search, sort, save and reapply a view. |
| WB2-073 | Add rows menu for all sources | — | [#185][f185] | **Partially complete** | **Salesforce and Pipedrive missing.** CSV, list, paste and webhook run in the browser; Apollo and Sheets show their setup messages. |
| WB2-074 | Add column menu with column picker | — | [#185][f185] | **Partially complete** | **“Add to list” has no email-column picker**, so emails found by an enrichment column can’t be used (all 110 rows skipped). The menu also offers two columns no provider can fill. |
| WB2-075 | Column settings panel | [#339][b339], [#352][b352] | [#186][f186], [#193][f193] | Complete | Tests; browser inputs, source order, stop rule, per-row maximum, condition builder. Own-key drag order by tests. |
| WB2-076 | Run menu, preview, runs panel | [#339][b339], [#352][b352] | [#186][f186], [#210][f210] (open) | Complete | Browser: preview, short-balance choice (charged exactly 3 of 3), pause, resume, cancel. A skip reason shown twice is fixed in #210 (not merged). |
| WB2-077 | Cell states and side panel | [#352][b352] | [#186][f186], [#210][f210] (open) | **Partially complete** | Panel verified. **AI cells showed internal codes (`model_only`)** as their badge. Fixed in #210, not merged. |
| WB2-078 | Export menu | [#352][b352] | [#186][f186] | Complete | Browser: all rows, filtered rows, large emailed export. |
| WB2-079 | Empty state, templates, tour | [#352][b352] | [#186][f186] | Complete | Browser: three starting points, template with columns, tour dismissed (remembered per browser). |
| WB2-080 | Copy pass | — | [#187][f187] | Complete | Component tests; no old wording found in V2 sources; errors seen said what to do (except the unfillable columns, C7). |
| WB2-081 | Small-screen notice | — | [#187][f187] | Complete | Browser at 1100 px: notice, view only, export still offered (that choice awaits confirmation). |
| WB2-090 | Streaming export, emailed over 10k | [#339][b339], [#341][b341], [#353][b353] | [#188][f188], [#194][f194] | **Needs verification** | Browser with local storage and mail: 10,500 rows by emailed link, cancel sends nothing, logged. **Production storage and email never verified**; meaning of “starts within 5 s” undecided. |
| WB2-091 | CSV injection protection | [#339][b339], [#341][b341], [#353][b353] | [#188][f188], [#194][f194] | Complete | Tests; browser export: 6 of 6 formula-like values prefixed. |
| WB2-100 | Read-only archive | [#342][b342], [#357][b357] | [#189][f189] | Complete | Browser: archived tab; old run and activate answer 409 naming Convert. |
| WB2-101 | Convert to new workbook | [#342][b342], [#357][b357] | [#189][f189] | Complete | Fixture tests (rows, columns, results, no charge). Browser: rows and people carried, balance unchanged; results not shown (the local old run failed). No real archived data. |
| WB2-102 | Removal plan | [#342][b342], [#357][b357] | — | **Blocked** | Runbook and gate exist; **no removal code**; needs a GA date, six months or full conversion, and retention approval. |
| WB2-110 | Load test meets PRD §10 | [#345][b345], [#367][b367] | — | **Partially complete** | **Targets missed** (blocker C3). |
| WB2-111 | Nightly reconciliation of holds and charges | [#344][b344], [#364][b364], [#367][b367], [#380][b380] (open), [#382][b382] (open) | — | **Blocked** | Charges reconciled. **Holds can’t be checked on `develop`**; nightly run is missed on the server schedule (#380, #382 open). |
| WB2-112 | Security review, scan, fix high and critical | [#343][b343], [#344][b344], [#365][b365], [#366][b366], [#367][b367], [#381][b381] (open) | [#198][f198], [#199][f199], [#209][f209] (open) | **Partially complete** | Review highs fixed. **`develop` audit: backend 6 high; frontend 3 critical, 9 high.** M4 open, M6 partly, M5 awaits approval; no penetration test. |
| WB2-113 | Find-rate comparison | [#346][b346], [#375][b375] | — | **Blocked** | **No real run.** Needs provider keys, 1,000 authorised records, spend approval. Simulated run: new waterfall 2 points lower on email. |
| WB2-114 | Usability test | [#346][b346], [#375][b375] | — | **Blocked** | **0 of 5 sessions.** |
| WB2-115 | Help page and video | — | [#190][f190], [#204][f204] | **Needs verification** | Browser: page, skip link, 149 s video plays with captions. No human accuracy sign-off or screen-reader check. |
| WB2-116 | Rollout internal → beta → GA | [#347][b347], [#378][b378] | — | **Blocked** | No stage started; exit gates unmet. |

## C. Critical blockers

| # | Missing requirement | Evidence | Who | Action | Test that closes it |
|---|---|---|---|---|---|
| C1 | Credit holds in the shared reservation system (030, 051, 052, 111; gates B3, B5, B8, G1) | `credit_holds` on `develop` has no workbook support; runs answer `RUNS_UNAVAILABLE` in production mode | SahilPreet (shared billing); interface review Sahil Sawal | Review #380; then deploy every instance and switch it on in a non-production environment | Preview maximum equals reservation; killed worker, retries and duplicates charge once; holds visible across processes; reconciliation records holds `checked` |
| C2 | No managed provider name reaches the browser (045, 070; gate B2) | Reproduced today: Workbooks pages download `enrichment/page-….js`, naming MillionVerifier, ZeroBounce, NeverBounce, Hunter, Datagma and others | Frontend | Merge #208 and deploy | Network scan of every Workbooks screen on the deployed site |
| C3 | 100k targets, PRD §10 (110; gate B6) | Table below | Engineering; product and infrastructure for index and database size | Decide the search index (helps search only) and database capacity; define “export starts within 5 s” | Repeated combined-load runs, with and without import, on an idle machine of production size, all targets met |
| C4 | Reconciliation clean for 7 days (111; gate G1) | Not started. Holds unchecked; the 03:15 UTC run falls when the server is scheduled off, weekends too | Billing and infrastructure | C1; merge #382 (makes up a weekday run); keep the server on at weekends; confirm a made-up run counts | Seven consecutive recorded clean days in beta |
| C5 | No open high or critical security finding (112; gate G4) | Audit of `develop` today: backend 6 high (`xlsx` ×2, `nodemailer` ×2, `deepmerge-ts`, `zod`); frontend 3 critical, 9 high (Next.js 14). M4 Sheets scope open; M6 open for “Delete person” | Security owner, engineering | Merge #381 and #209; choose a fix for `xlsx`; plan `zod` 4; decide M4; approve M5; fix M6; commission a penetration test | Clean `pnpm audit --prod`; closed findings; external report |
| C6 | Find rate at least the old waterfall’s (113; gate G2) | No real comparison. Simulated: email −2.0 points, from a pattern guess the new waterfall lacks | Product, data protection, budget owner | Provide keys, 1,000 authorised records, approval; run 100 rows first | Per-field rates on the same sample |
| C7 | Every PRD §7.3.2 column returns values (040, 044, 074) | `linkedin_profile` and `company_domain` have **empty** provider lists; the menu offers both; a preview says “No data source is available… Check its sources”, which the user cannot do. Company data adapters return no revenue band or LinkedIn URL. PRD §4 excludes new adapters | Product owner | Decide: hide them, or approve adapters | A real run of each offered column returns a value, or the column is not offered |
| C8 | Salesforce and Pipedrive import and push (023, 064, 073) | Not built; no connector exists | Product owner, integrations | Build the connectors or record a scope decision | Import of contacts and companies and an update of the same record, per CRM |
| C9 | Four of five new users finish unaided in five minutes (114; gate G3) | 0 of 5 | Product, a moderator | Run the sessions with the prepared protocol | Recorded results |
| C10 | Real integrations (024, 025, 056, 065, 090) | Only stand-ins or local services; Apollo fix not deployed; no Sheets credentials named in deploy config | Integration owners | Provide non-production accounts and approval | Real Apollo import; real Google import and revoke; real mail for runs and exports; export from production storage; approved webhook receiver |
| C11 | A working, current environment (116, gate B8) | Section F | Infrastructure | Repair the deploy path; decide where V2 runs | A successful deploy and smoke test |
| C12 | Approvals | Unsigned: ADR 0020–0023, webhook security (3 questions), Sheets scope, retention, M5 behaviour change, two monitoring thresholds, alert owner. Real archived data never converted (gate G5) | Named owners needed | Record decisions | Signed records; converted copy of authorised archived data |

### Performance measured today (C3)

2 database CPUs, 100,000 rows, three enrichment columns, five users, 180 s, p95 ms; **bold** misses. Code: `develop` d4bf95bf plus the mail-package change of #381. **Only the first run was on mains power**; other containers were running. Raw: `data/wb2-final-audit-load-*.json`.

| Run | Window (<300) | Sort (<1500) | Filter (<1500) | Search (<1500) | Largest (<1500) |
|---|--:|--:|--:|--:|--:|
| mains | 298 | **1707** | **1541** | 1403 | **1942** |
| battery, 100k import running | **310** | 1300 | **1745** | **1968** | **2551** |
| battery | **327** | **2612** | **3997** | **3063** | **3503** |
| battery, 100k import running | **441** | **2508** | **5339** | **2192** | **3933** |

Live updates (0.6–0.8 s) and import under load (52 and 60 s) met their targets; no request errors, wrong values or reconciliation findings.

## D. End-to-end verification

### Tests run today on `develop`

| Suite | Result |
|---|---|
| Backend Workbooks and legacy-workbook tests | 50 files, 2,415 passed; 50 tests skipped, 5 files skipped (benchmarks among them) |
| PAL / shared / database packages | 88 / 439 / 194 passed (database: 22 skipped, 1 todo) |
| Frontend, all | 175 files, 1,635 passed; production build succeeds |
| Backend CI on 3af67f48 | passed |
| Frontend browser tests (CI) | **fail on `develop`: 61 failed, 10 passed.** #208 and #209 fail the same tests, none new |

Integration: all 31 distinct Workbooks API calls found in the frontend match a registered backend route; the isolation suite covers every registered V2 route. One payload gap was found (074: “Add to list” sends no input mapping).

### Workflows

| Workflow | Real browser, local stack | Automated tests only |
|---|---|---|
| Feature switch, list page, create, duplicate, delete, restore | yes | rename from the list, row limit |
| CSV import, paste, type, rows from a list, inbound webhook, source filter | yes | 100k size, smart lists, Search selection, HubSpot, Apollo, Sheets imports |
| Columns, condition builder, formula, AI column (stand-in reply) | yes | own-key ordering, dependent columns |
| Enrichment preview, run, live cells, cell panel, pause, resume, cancel, short balance | yes (stand-in providers and holds) | crash recovery, limits, reuse charging, rate limits |
| Add to list (run), add to sequence (preview), webhook address guard, CRM not connected | yes | successful enrolment, CRM push, webhook delivery |
| Filter, sort, search, saved view, edit, undo, copy | yes | keyboard map, 100k scrolling (measured separately, laptop) |
| Export, filtered export, emailed large export, cancel, formula protection | yes (local storage and mail) | S3-compatible storage, retention sweep |
| Archive, 409 on old routes, convert | yes (people carried) | converted results, erasure, retirement gate |
| Member permissions, other workspace, narrow screen, help page and video, own-key refusal, notification | yes | |

Not verified anywhere: a deployed environment, real data providers, real billing holds, real Salesforce, Pipedrive, Google or Apollo data. Details: `data/wb2-final-audit-browser-checks.txt`.

## E. Release decision: **BLOCKED**

| Gate | Requirement | State today |
|---|---|---|
| B1 | Tenant isolation green | **Met** (tests, local) |
| B2 | No managed provider name in the browser | **Not met** (C2) |
| B3 | No double charges, including after crashes | **Not met on real billing** |
| B4 | Misses, errors, skips, reuse cost zero | **Met** in tests and locally (see 046 on what counts as reuse) |
| B5 | Preview maximum equals reservation | **Not met on real billing** |
| B6 | 100k grid, import, export meet §10 | **Not met** (C3) |
| B7 | Formula sandbox and CSV injection tested | **Met** |
| B8 | Runs possible in production | **Not met** |
| G1 | Reconciliation clean 7 beta days | **Not started** |
| G2 | Find rate at least the old one | **Not met** |
| G3 | 4 of 5 users | **Not met** |
| G4 | No open high or critical security finding | **Not met** |
| G5 | Old workbooks archived and conversion works | **Not met on real data** |

**Internal testing** needs the PRD’s internal exit gate (CSV → find email → export at 100k rows) on a real environment: runs cannot start there. People can try the flow on a local stack with stand-ins; that is not the internal stage. **Beta** also needs B2, B3, B5, B6, B8 and the PRD exit gates; **GA** needs G1–G5.

## F. Deployment, as inspected

Read from configuration and public responses. The server, its database and secrets were not accessed.

| Area | Finding |
|---|---|
| Environment | One: the Google Cloud server behind `stg.skoutai.io`, which also serves `www.skoutai.io/app`. Production mode |
| What is live | Last successful deploy: d4bf95bf. **#377 and #378 are merged but not deployed**: one deploy failed on the image registry, the next because the pipeline could not reach the server over SSH; a re-run was cancelled. API health and sign-in answered 200 at 20:56 IST |
| Pipeline | The failure step rolls back every service even if nothing deployed; fix in [#383][b383] (open). The server itself needs checking |
| Migrations | Apply in order on a fresh database. Two old non-workbook journal entries have out-of-order timestamps and two early SQL files are not journalled; the migration gate accepts this |
| Entitlement | `feature.workbooks_v2` off by default; off and on verified locally |
| Redis and workers | One API process runs the workbook workers (`SKOUT_PROCESS_ROLE` default `all`; the separate worker service has no replicas unless set) |
| Storage and email | Configured through the deploy overrides (S3-compatible bucket, SMTP). Delivery never verified |
| Providers | Deploy source names OpenRouter, Hunter, PDL, Datagma, MillionVerifier and Lusha keys; none for Wiza, Google Sheets or HubSpot company scopes. Values not inspected |
| Billing | `WORKBOOK_CREDIT_HOLDS` is set nowhere; enrichment runs unavailable |
| Monitoring | Workbooks metrics and generic CustomerOps alert policies exist. Delivery of an alert never verified; no alert owner; new thresholds unapproved; nothing alerts while the server is off |
| Rollback | Switching a workspace off was verified locally with the #378 code, **which is not deployed**; before #378 a working run kept charging until its block ended |

## G. Defects found in this audit

| Defect | Task | Action |
|---|---|---|
| CRM pushes missing from the activity feed | 016 | **Fixed** in [#384][b384] (open), with two checks that fail without it |
| AI cells badge `model_only` / `web_research` | 077 | **Fixed** in [#210][f210] (open), with a test |
| Action preview lists the same skip reason twice | 076 | **Fixed** in [#210][f210] (open), with a test |
| “Add to list” cannot choose the email column | 074, 063 | Not fixed: needs a decision on how a chosen column combines with the automatic mapping (follow-up 2) |

Neither pull request is merged. Full suite on [#384][b384]: API 6,064 passed, 59 skipped. Full suite on [#210][f210]: 176 files, 1,637 tests passed.

## H. Proposed follow-up plan (no new tasks; references only)

| Order | Work | Original tasks | Owner |
|--:|---|---|---|
| 1 | Repair the server and deploy path; merge #383 so #377 and #378 go live | 116 | Infrastructure |
| 2 | Review and merge #384 and #210; add the email picker to “Add to list” | 016, 076, 077, 074 | Engineering |
| 3 | Merge #208 | 045 | Frontend |
| 4 | Billing owner reviews #380; verify holds on a non-production environment; merge #382; decide weekends | 030, 051, 052, 111 | SahilPreet, release owner |
| 5 | Merge #381 and #209 (click through a preview first); settle `xlsx`, `zod`, M4, M5, M6; book a penetration test | 112 | Security |
| 6 | Decide index and database size; re-measure | 110 | Engineering, infrastructure, product |
| 7 | Decide the two unfillable columns, Salesforce/Pipedrive scope, and reuse for unlinked rows | 040, 074, 023, 064, 073, 046 | Product |
| 8 | Real integration checks with test accounts | 024, 025, 043, 056, 065, 090 | Integration owners |
| 9 | Find-rate run, usability sessions, help sign-off | 113, 114, 115 | Product |
| 10 | Real archived-data conversion, retention and architecture sign-offs | 101, 102 | Data owner, legal, architecture |

[b306]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/306
[b307]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/307
[b308]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/308
[b309]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/309
[b311]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/311
[b315]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/315
[b316]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/316
[b317]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/317
[b318]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/318
[b319]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/319
[b320]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/320
[b321]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/321
[b322]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/322
[b323]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/323
[b324]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/324
[b325]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/325
[b326]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/326
[b327]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/327
[b331]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/331
[b332]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/332
[b333]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/333
[b334]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/334
[b335]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/335
[b336]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/336
[b337]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/337
[b338]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/338
[b339]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/339
[b341]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/341
[b342]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/342
[b343]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/343
[b344]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/344
[b345]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/345
[b346]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/346
[b347]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/347
[b349]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/349
[b350]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/350
[b351]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/351
[b352]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/352
[b353]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/353
[b357]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/357
[b364]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/364
[b365]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/365
[b366]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/366
[b367]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/367
[b375]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/375
[b377]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/377
[b378]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/378
[b380]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/380
[b381]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/381
[b382]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/382
[b383]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/383
[f164]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/164
[f165]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/165
[f166]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/166
[f167]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/167
[f168]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/168
[f169]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/169
[f170]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/170
[f171]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/171
[f172]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/172
[f173]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/173
[f174]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/174
[f181]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/181
[f182]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/182
[f183]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/183
[f184]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/184
[f185]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/185
[f186]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/186
[f187]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/187
[f188]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/188
[f189]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/189
[f190]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/190
[f191]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/191
[f192]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/192
[f193]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/193
[f194]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/194
[f198]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/198
[f199]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/199
[f204]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/204
[f208]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/208
[f209]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/209
[b384]: https://github.com/sailishkang-skout/Skout-AI-Backend/pull/384
[f210]: https://github.com/sailishkang-skout/Skout-AI-Frontend/pull/210
