# Workbooks V2: WB2-075 to WB2-079 acceptance (2 December 2026)

For: reviewers of backend #339 and frontend #186 and the pull requests stacked on them.

**Not complete.** Real enrichment providers, real AI, real shared billing, real email and any deployment are unverified.

"Local" below means: the real API, Redis queue and workers, Postgres and an S3-compatible store on one laptop (on battery), a real browser, and **stand-ins** for data providers and the AI model.

## Checklist

| Requirement | State | Evidence or gap |
|---|---|---|
| **075** input mapping, waterfall, stop rules, max credits, "Only run if" (WF-2 to WF-7) | Met (tests, earlier local browser) | |
| 075 "Only run if" on AI and action columns | **Added**; local | Condition saved in the screen on an AI column, shown under the column's new name after a rename and reload, honoured by a run (5 run, 1 "skipped: condition"); the referenced column cannot be deleted. Action column opens the same builder |
| **076** preview, run choices (RUN-1, RUN-2) | Met local | Preview: 4 run, 1 condition, 1 missing input; 2 found, 2 credits charged |
| 076 pause, resume, cancel, reload (RUN-4) | Met local | Paused at 75 of 300, unchanged after reload; cancel: 80 found, 80 charged |
| 076 run counts after cancel | **Defect fixed** | A cancelled run kept reporting rows as running when answers arrived too late |
| 076 short balance (RUN-3) | Met on the **stand-in holds only** | Balance 3, 12 rows: 3 found, balance 0, paused with the reason, kept after reload |
| 076 stale preview | Met local | A row added after the preview: nothing started |
| 076 real providers, real AI | **Blocked** | No keys |
| 076 reserve, commit, release on shared billing (RUN-7) | **Blocked** | Shared reservations don't support workbooks; production enrichment runs stay refused (`RUNS_UNAVAILABLE`) |
| **077** states and side panel (WF-8) | Found, not found, error, needs input, skipped, running: met local | Panel showed value, verification, confidence, credits, time, reason, "Skout data", retry; retry opened the preview for that one row; no provider name on screen or in answers |
| 077 "queued" state | **Partly met** | Only rows waiting on another column are shown as queued (documented behaviour). Other rows waiting their turn in a run are blank. Showing them means writing a cell per row at run start (up to 100,000): product and performance decision |
| 077 skip wording | Minor | A condition skip reads "Skipped: condition. Check the column's settings and the values it reads." |
| **078** scopes, columns, injection guard, activity (EXP-1, EXP-2, EXP-4) | Met (tests, #339, #341) | |
| 078 10,000-row threshold | Met local | 10,000: download at once (first byte 24 ms). 10,001: background |
| 078 real Redis worker and S3-compatible storage | Met local (MinIO) | Real AWS S3 not tried |
| 078 requester only, sign-in, feature off, after 7 days | Met local | 404 for another admin, 401, 403, 410 |
| 078 "100,000-row export starts streaming within 5 s" (PRD §10) | **Not met as written / needs a product decision** | Over 10,000 rows nothing streams to the person: the file is made first, then downloaded from an emailed link. Quiet laptop, 10 columns, 18 MB: ready 4.9, 4.9 and 5.6 s after the click; with three runs and five users (WB2-110) 7.5 to 17 s. The "pass" for export start in the WB2-110 report measured the first rows inside the server, not what the person receives |
| 078 real email delivery | **Blocked** | No mail service; exports report `emailed: false` and stay downloadable |
| 078 erasure removes export files | **Defect fixed** | #343 removed finished files, but an export being written (or finished while the erasure was saved) kept the person. Reproduced, fixed |
| 078 retention | Met (tests) with limits | Downloads end after 7 days and a sweep deletes the file; old versions in versioned buckets stay until the bucket lifecycle |
| 078 storage outage | Weak | With storage frozen the export stayed "processing" for 400 s and then completed; no timeout on storage calls, only the 30-minute stale sweep |
| 078 queue outage | **Not met through the app** | With Redis stopped the whole Workbooks API answers 500 (not the export's `503`); frozen, requests hang. API-wide, not specific to exports |
| **079** empty state (UX-2) | Met local | All three buttons open their flows |
| 079 templates (UX-4) | Met local | All three create their columns through the ordinary API; a failed column leaves no workbook |
| 079 closing the page while a template is made | **Partly met** | Leaves a workbook with some columns (2 of 5 in the check). It can be used or deleted. Making it all-or-nothing needs a server-side create, which "through the ordinary APIs" does not give |
| 079 guide (UX-3) | Met local | Four steps, other controls usable, not shown again in that browser |
| 100,000-row grid scrolling | **Not measured** | Left for the full end-to-end pass |
| Architecture sign-off for `workbook_exports` | **Not given** | `docs/adr/0022-workbook-exports-architecture-gate.md` |

## Recommendation

#339 and #186 are **ready for code review, not for release**. #339 must not be released without #343 and this erasure fix. Release needs the blocked items above, a decision on the export-start target and on the queued state, and the architecture sign-off.
