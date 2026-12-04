# Workbooks V2: the six business decisions (4 December 2026)

Written for: the product owner, engineering reviewers, and the privacy and security owners.

**Everything here is local.** Nothing was deployed or enabled for a workspace. No real Google account, mail server, CRM or data provider was used.

Words used below:

- **Implemented**: the code is written.
- **Locally tested**: covered by automated tests against a real database, with stand-ins for outside services.
- **Browser verified**: seen in Chromium against the built web app and a local API with stand-ins.
- **Integration verified**: seen working with the real outside service or a deployment. **Nothing here is.**
- **Awaiting approval**: needs a named person before it can be called done.

## Summary

| # | Decision | Task IDs | Implemented | Locally tested | Browser verified | Integration verified | Awaiting approval |
|---|---|---|---|---|---|---|---|
| 1 | Export accepted and queued within 5 s | WB2-090, 078 | Yes | Yes | Yes | No | Product: see "test conditions" |
| 2 | Hide the two columns nothing can fill | WB2-074, 040 | Yes | Yes | Yes | No | No |
| 3 | Run-finished email on by default, can be turned off | WB2-056 | Yes | Yes | Setting and link; no email sent | No (real mail) | Product: the 10-minute rule |
| 4 | Export below 1280 px | WB2-081, 078 | Already offered; small changes | Yes | Yes, five widths | No | No |
| 5 | Minimum, read-only Google scope | WB2-025, 112 (M4) | Scope unchanged; explanation added | Yes | Wording | No (real Google) | **Security owner: confirm the scope** |
| 6 | A deleted person is not re-added by an import under way | WB2-027, 112 (M6) | Yes, keeping nothing about them | Yes | Yes | No | **Privacy and security** |

## 1. Export accepted within 5 seconds

**Before:** the two queue time limits added up to 7 s, and a large export was counted by putting every row in order first. The dialog said "Waiting", offered no retry after a queue failure and none after a failed export.

**Now:** the queue gets 1 s to answer and 2.5 s to take the job; rows are counted without sorting; acceptance, queue wait, file writing and handing the email to the mail server are logged separately (see `docs/api/workbooks-v2-exports.md`). The dialog says "Queued" or "Preparing", that a link will be emailed, and offers "Try again" and "Export again".

| Acceptance criterion | Evidence |
|---|---|
| Accepted within 5 s | Real queue that stops answering: refused in about 2.5 s (test). Local, idle, 100,000 rows × 8 columns, real queue, 3 requests each: all rows 0.06–0.07 s, sorted 0.02–0.05 s, searched and sorted 0.2–0.3 s. Under combined load (100,000 rows, three enrichment columns running, five users, 2 database CPUs, one run): accepted in 38 ms, file ready in 6.3 s |
| Large exports don't block the request | Over 10,000 rows the request only records and queues; a test checks no file or email exists when it answers |
| Queued, processing, completed, failed are understandable | Component tests; browser: queue failure message with "Try again" after about 2.8 s, then accepted, preparing, ready |

In that load run the grid window (p95 331 ms against 300), sort, filter and search (2,430 against 1,500) and the largest request (3,372 against 1,500) missed their targets, as in earlier reports. This change does not touch those queries; the run was not repeated or compared with a baseline.

**Test conditions** were not defined anywhere. The measurements above are the ones used; product should confirm them. Not measured: a deployed queue, production storage, email delivery to an inbox.

**Known limit, not changed:** when Redis accepts connections but stops answering, every API request hangs, export included, because the global rate limiter waits on Redis without a time limit (seen locally by pausing Redis: no answer within 60 s, `/me` too). Fixing it touches every route and what rate limiting does in an outage. It needs its own ticket.

No timing columns were added to `workbook_exports`: open pull requests #379 and #380 both add migration `0213`, and a third migration would add to that collision. If timings are wanted in the database, add them after those merge.

## 2. The two columns nothing can fill

They are `linkedin_profile` ("LinkedIn profile") and `company_domain` ("Company domain from name"): both have an empty provider list in `WORKBOOK_PROVIDERS_BY_OPERATION`.

| Acceptance criterion | Evidence |
|---|---|
| Not addable in the normal UI | Picker and help text list four enrichment kinds (tests; browser) |
| Existing workbooks keep working | A column of a hidden kind is still read, edited, duplicated and referred to; its values stay (test; browser: values shown, settings say no new ones can be added). No data or schema change. Old-workbook conversion never creates these kinds |
| Backend refuses new ones | `422 COLUMN_OPERATION_UNAVAILABLE`, nothing changed (test) |
| A future provider | Add it to the provider list, and remove `offered: false` in the web app |

Not changed: running an existing column of these kinds. The walkthrough video was recorded before this change and was not re-checked or re-recorded.

## 3. Run-finished email

Email was already sent unless a person had chosen otherwise, but there was no row in Settings to turn it off.

**Now:** Settings → Notifications has "Workbook run finished" (In-app + email, or In-app only), on until turned off; it follows "Default for all types" where it has no choice of its own, as the API does. Each email links to the setting. The in-app notification now opens the run.

| Acceptance criterion | Evidence |
|---|---|
| Default on | Tests; browser |
| Off and on again | API and component tests; browser, kept after reload |
| Completed, cancelled, failed | One email each for a long run, however it ended (test). Nothing in the engine marks a run `failed` today |
| No duplicates | Concurrent and repeated delivery, retries, restart and a crash mid-send (tests). A crash mid-send can lose an email, never repeat one |
| Link to the run | Email text (test); notification (browser) |

**Rule kept, please confirm:** an email goes only for runs that took more than 10 minutes (PRD RUN-9). The decision did not say to change that. If every run should be emailed, it is one constant.

## 4. Export below 1280 px

Export was already offered below 1280 px, with no restriction in the API. Browser results at 1280, 1024, 768, 375 and 320 px, for the choices, queue failure, accepted, ready and recent-exports states:

- no sideways page overflow, and no sideways scrolling inside the dialog;
- no button, box or link outside the window or the dialog;
- every action could be reached and clicked.

Chromium only, no physical device and no screen reader. Exporting still needs `enrichment:capture` at any width.

## 5. Google Sheets permission

The only scope requested is `spreadsheets.readonly`, and import and pull only send `GET`. The scope was **not changed**: production permission configuration waits for the security owner, and no Google scope is both read-only and limited to chosen files. Settings and "Add rows" now say plainly what Google will ask and how far it reaches. Review record: `docs/security/workbooks-v2-sheets-scope-decision.md` (unsigned). Never tried against Google.

## 6. Deleting a person while an import is under way

**Before:** "Delete person" left imports under way alone, so their line, CRM record or search result was added afterwards.

**Now:** the deletion ends, in its own transaction, each import that could still add them. **No suppression record, hash or other trace is kept.** Chunks and deletions are serialised, which also closed a fault where a list or Search addition could add back someone deleted or erased just after it had read them. Behaviour, limits and the open questions: `docs/security/workbooks-v2-deletion-during-import.md`.

| Acceptance criterion | Evidence |
|---|---|
| Not re-created by that import | CSV waiting and running, Google Sheets pull mid-read, list addition, Search addition mid-batch, smart list before and during reading, CRM import before and during reading (tests) |
| Concurrent workers can't bypass | Two workers held mid-chunk while the deletion arrives; an addition that had read its batch before the deletion |
| Other workspaces unaffected | CSV and CRM imports of another workspace finish |
| Auditable | Counts in `enrichment.delete` and `workbook.person.erased`; each ended import keeps its status |
| Retention and adding again, documented and **approved** | Documented. **Not approved** |

The trade-off a reviewer should see: with nothing kept, deleting one person ends **every** CRM and Apollo import under way in the workspace.

## Verification

| Check | Result, 4 December |
|---|---|
| Backend full suite, before commit | API 450 files, 6,095 passed, 59 skipped; every other package passed |
| Backend build, type check, lint, five repository checks | Passed |
| Backend, after the full run | One deletion test was rewritten to reproduce the old fault; its file passes (58) |
| Frontend full suite, before commit | 176 files, 1,655 passed; type check, lint and production build passed |
| New tests against the previous code | 19 backend and 12 frontend tests fail there. The others added are guards that also passed before: for example read-only Google calls, duplicate-free run emails, and a person whose line is in the chunk being written |
| Browser | Chromium against the production web build and a local API with stand-ins: the rows marked "browser" above |
| Load | One run of the 100,000-row combined load test (section 1) |

## Dependencies and approvals outstanding

| What | Who |
|---|---|
| Confirm `spreadsheets.readonly` for production (M4) | Security owner |
| Approve "keep nothing, end the imports", or specify a minimal record and its retention (M6) | Privacy and security owners |
| Confirm the load test as the export test conditions; confirm the 10-minute email rule | Product |
| Real Google account, real mail, deployed queue | Whoever holds them, after a deployment |
| Staging deploy: failing after the tunnel step on 4 December (a broken container record on the server) | Release owner; out of scope here |
