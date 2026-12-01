# Workbooks V2 usability test (WB2-114)

PRD Goal 1: a new user can upload a CSV, add a "Find work email" column, run it and export within 5 minutes, unaided.

## Status

**Not run. There are no participant results.** The test needs five people who have never used Skout and a moderator; none of that exists yet, and no result below may be filled in without a real session.

## Pass rule

At least 4 of 5 participants finish the whole flow unaided within 5 minutes. A participant who needed help, or who did not produce an export, does not count as a pass.

## Setup

- A clean workspace with the Workbooks V2 flag on, a test credit balance and a test provider configuration, so no real customer is billed. Nothing in the workbook list beforehand.
- `docs/reports/data/wb2-113-synthetic-sample-1000.csv`, or any CSV of people and company information with 20–50 rows (name, company, domain). Same file for every participant.
- Participants: five new to Skout, not employees who know the new workflow. Fresh browser profile, signed in by the moderator.
- A screen recording and a stopwatch. Moderator and participant on a call or in the room.

## Script (read aloud, nothing more)

"You have a CSV of people and the companies they work at. Using Skout, find each person's work email and export the results. Start when you are ready. Please think aloud. I can't help, but you can stop at any time."

Timing starts when the participant says they begin and stops when an exported file exists. The moderator gives no hints, answers no questions about the product, and records any time they were asked something. A stuck participant who stops is recorded as not finished.

## What to record for each participant

| Field | |
|---|---|
| Participant (P1…P5, no names) | |
| Prior tools (spreadsheets, Clay, Apollo, none) | |
| Finished the whole flow | yes / no |
| Time (mm:ss) | |
| Help needed (what, when) | |
| Steps and times: upload, add column, map inputs, run, read cell states, export | |
| Where they hesitated, got stuck or made a mistake | |
| What they said the cell states meant (found, not found, skipped, error) | |
| Feedback and suggested changes | |

## Round 1 results

| Participant | Finished | Time | Help | Stuck at | Feedback |
|---|---|---|---|---|---|
| P1 | not run | | | | |
| P2 | not run | | | | |
| P3 | not run | | | | |
| P4 | not run | | | | |
| P5 | not run | | | | |

Passed: not measured. Success: not measured.

## If fewer than 4 of 5 pass

Keep the Round 1 table as it is. List each friction point with how many participants hit it. Fix only that friction (labels, empty states, validation, loading states, error messages), no new features. Run Round 2 with five new participants, recorded in its own table below Round 1.

## Where to look first (from reading the flow, not from a test)

The flow lives in `src/components/workbooks-v2` in the frontend: `csv-import.tsx` (upload and column mapping), the add-column menu and `lib/workbooks-v2-columns.ts` ("Find work email" and its input mapping), `run/` (cost preview and start) and `export/`. These are candidates for a moderator to watch, not findings.
