# Workbooks V2 usability test (WB2-114)

PRD Goal 1: a new user can upload a CSV, add a "Find work email" column, run it and export within 5 minutes, unaided.

Written for: the moderator, the product owner and reviewers. Updated 3 December 2026.

## Status

**Not run. No participant has taken part, so there are no results and no findings from users.** Five genuine participants and a human moderator are needed. The session setup has been built and checked by script; that check is not a pilot and not a session.

## Pass rule

At least 4 of 5 participants finish the whole flow unaided within 5 minutes. A participant who needed help, or who produced no export, does not pass.

## Recruitment (not started)

Five people who have never used Skout and who would be Workbooks users: sales development, account executives, revenue operations or growth. Not anyone who built or tested the feature, and not simulated users.

Screening questions: Have you used Skout before? (must be no) What is your role? How often do you build or clean contact lists? Which tools do you use for it (spreadsheets, Clay, Apollo, a CRM, none)? Record only the answers, against P1–P5. Keep names and contact details outside this repository, with the person recruiting.

## Consent (read before anything is recorded)

> "We're testing the product, not you. We'd like to record your screen and voice, to review where the product was unclear. The recording is seen only by the team, stored privately and deleted by <date>. Your name won't appear in any report. You can stop at any time. May we record?"

Record yes or no and the time. If no: take notes only.

## Setting up (moderator)

Runs can't start where `NODE_ENV` is `production`, **including staging**, so sessions use a local environment with stand-in providers: no real lookup, customer or charge.

```bash
# a throwaway local database (its name must contain "usability") and Redis
export DATABASE_URL=postgresql://…@localhost:<port>/wb_usability REDIS_URL=redis://localhost:<port>
pnpm build && pnpm db:migrate
cd apps/api
npx tsx scripts/usability-session.ts serve                 # stand-in providers and the API on :3301
npx tsx scripts/usability-session.ts participant P1        # a new account and empty workspace
# frontend, in its repository:
NEXT_PUBLIC_AUTH_MODE=custom NEXT_PUBLIC_API_URL=http://127.0.0.1:3301 AUTH_API_URL=http://127.0.0.1:3301 NEXT_PUBLIC_APP_URL=http://127.0.0.1:3300/app pnpm build
NEXT_PUBLIC_AUTH_MODE=custom NEXT_PUBLIC_API_URL=http://127.0.0.1:3301 AUTH_API_URL=http://127.0.0.1:3301 npx next start -p 3300
```

- A new account and a fresh browser profile for each participant. **Sign them in yourself** with email and password ("Continue with Google" does not work here).
- Give them `docs/reports/data/wb2-114-session-prospects.csv`: 30 invented people. Of every ten, seven get an address, two get "Not found" and one gets "Error", by design.
- Leave the product's welcome tour and workbook guide in place: a new user gets them. Time spent in them counts.
- The environment runs on the moderator's machine, so sit together, or share the screen with remote control.

## Pilot (not run)

One person who fits the profile or, failing that, a colleague who has not seen Workbooks. Not counted in the five.

| Check | Result |
|---|---|
| Sign-in, empty workspace, file to hand | |
| Task wording understood without explanation | |
| Recording and timer work | |
| Whole session fits in 30 minutes | |
| Changes made to the setup or wording | |

## Tasks (read aloud, nothing more)

Task 1 is the PRD's, and the only one timed against the pass rule. Ask 2–4 afterwards.

1. "You have a file of people and the companies they work at. Using Skout, find each person's work email and get the results out as a file. Start when you're ready. Please think aloud. I can't help, but you can stop at any time." Timing: from "I'll start" to an exported file existing.
2. "Before you spend anything on another lookup like this, find out the most it could cost you."
3. "Some people have no email. Tell me what happened to them, in your own words, and what you'd do next."
4. "Look at how the email lookup is set up. What does it use to find someone, and what would you change?"

## Moderating

No hints, no product answers. If asked, say "What would you try?" and note the time. Prompt only with "What are you thinking?" after 20 seconds of silence. Do not point, name buttons or react to mistakes. A stuck participant who stops is recorded as failed, then may be shown.

After each task: "How easy was that, from 1 (very hard) to 7 (very easy)?" and "Why that number?"

## Record for each participant

Participant: P__ · Role: · Prior tools: · List work how often: · Consent to record: yes / no

| Task | Completed / partly / failed | Time (mm:ss) | Help (what, when) | Errors and recovery | Hesitated or confused at | Quotes (their words) | Ease (1–7) |
|---|---|---|---|---|---|---|---|
| 1 | | | | | | | |
| 2 | | | | | | | |
| 3 | | | | | | | |
| 4 | | | | | | | |

Steps within task 1, with the time each was reached: reached workbooks · made a workbook · uploaded · mapped · imported · added the column · saw the cost · started the run · read the results · exported.

Their words for the cell states (Verified, Not found, Error): · What they would change:

Keep **observed** ("clicked Run before adding a column") apart from **interpreted** ("probably expected Run to ask what to find").

## Round 1 results

| Participant | Task 1 | Time | Unaided | Stuck at | Ease |
|---|---|---|---|---|---|
| P1 | not run | | | | |
| P2 | not run | | | | |
| P3 | not run | | | | |
| P4 | not run | | | | |
| P5 | not run | | | | |

Sessions completed: **0 of 5.** Passed: not measured.

## Analysing

| Severity | Meaning |
|---|---|
| Critical | Stops task 1, or leads to money spent or data lost by mistake |
| Major | Needs help, or costs over a minute, for two or more people |
| Minor | Slows people who then recover |
| Cosmetic | Noticed, no effect on the task |

| # | Severity | Finding | How many of 5 | Task | Evidence (observed, quotes) | Likely cause (interpretation) | Recommended fix |
|---|---|---|--:|---|---|---|---|
| | | none yet | | | | | |

## If fewer than 4 of 5 pass

Keep the Round 1 table. Fix only the friction found, agreed first; no new features. Run Round 2 with five new participants, in its own table.

## Setup check, 3 December 2026 (a script, not a person)

Run on frontend `develop` 70e160c with the environment above, from a new account at 1440 × 900.

- The whole flow works: sign-in, new workbook, CSV upload and import, "Find work email" with its inputs mapped automatically, cost preview (30 rows, at most 30 Data Credits, balance 500), run, results (21 found, 6 not found, 3 errors, as designed; 21 credits used), export (30 rows, 21 with an address). The run itself took under 10 seconds.
- **No timing from it is a usability result.** A script knows where everything is.

Seen on screen. These are things to **watch**, not findings: nobody was observed struggling with them.

| Seen | Detail |
|---|---|
| The workbook guide stays on "1. Add rows" through importing, adding a column, running and exporting, until the person presses Next or Skip, and it lies over page content | At this size it covered the first column-mapping choice during import (a click there lands on the guide) and part of the run progress |
| A welcome tour ("about 54 stops") covers the first screen after sign-in | Nothing can be clicked until it is dismissed |
| The path from the first screen is Enrichment, then the Workbooks tab | The side menu has no "Workbooks" entry of its own |
| Import stays disabled until a duplicate rule is chosen; the reason shown is "Choose how to find duplicates." | No default is preselected |
| The dashboard says the ideal customer profile is not configured | From this setup's minimal profile; may distract |

Nothing in the product was changed: no problem has been confirmed with users, and no fix has been agreed.

## Completion

| Item | State |
|---|---|
| Protocol, tasks, consent, records, severity scale | done |
| Session environment, session file, script check of the flow | done |
| Recruitment of five participants | **not started** |
| Pilot with a person | **not run** |
| Five sessions, findings, recommendations from evidence | **not run** |
| WB2-114 | **Not complete** |
