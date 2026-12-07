# External penetration test (PAPI-116)

**Not booked.** Aditya approved asking 2 or 3 firms for quotes (2026-12-03), with the dates below. The feature owner
sends the requests and fills in the table; Aditya approves the firm. GA comes at least 4 weeks after the test.

An internal pen test ran on 2026-12-03 (Aditya); its findings are PT-1 to PT-6 in `security-review.md`. Give the firm
that report too, so they can retest those points.

## Proposed dates

These depend on when private beta starts. Moving one moves the rest.

| Step | Proposed | Notes |
|---|---|---|
| Quotes in, firm chosen | 2026-12-18 | Firms usually need 2 to 4 weeks' notice |
| Test | week of 2027-01-11 | On staging, with the beta build |
| Fixes and retest | by 2027-01-29 | High and critical findings only must be fixed before GA |
| GA, earliest | 2027-02-15 | 5 weeks after the test starts, and after 7 clean days of beta reconciliation |

## Scope to send to firms

- **Public API:** `https://stg.skoutai.io/api/public/v1/*` (via the website's proxy in production), every path in
  `openapi/v1.json`. Test and live keys for two separate workspaces, so they can try to cross between them.
- **Key management:** creating, rotating, revoking and limiting keys in the app (Settings → Developers) and in CustomerOps.
- **The add-on flow:** enabling the add-on, accepting terms, live access for trials, credit caps.
- **The docs site:** `/docs/api`, including "Try it", which takes a test key in the browser.
- **Out of scope:** the rest of the app, the CRM, and anything outside staging. No denial of service, no social engineering.

What we give them: two test workspaces with keys and credits, the OpenAPI spec, `threat-model.md` and `security-review.md`.

What we need back: a report with severity per finding, then a retest report for high and critical ones.

## Request for a quote (text to send)

> We are launching a public REST API and would like a quote for an external penetration test before general availability.
> Scope: the API (16 operations on 15 paths, OpenAPI 3.1 spec available), API key management, a paid add-on flow and a docs site
> with an in-browser "Try it" console. Testing on our staging environment in the week of 11 January 2027, with a retest
> of high and critical findings by 29 January. Please include: price for the test and the retest, days of testing,
> who would test, your accreditation (for example CREST or CERT-In empanelment), and a sample report.

## Quotes

| Firm | Price | Days | Retest included | Accreditation | Earliest start |
|---|---|---|---|---|---|
| | | | | | |
| | | | | | |
| | | | | | |
