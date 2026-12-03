# Workbooks V2 find-rate comparison (WB2-113)

PRD Goal 5: find rates match or beat the old fixed waterfall, per field.

Written for: the product owner, whoever approves provider spend, and reviewers. Updated 3 December 2026.

## Status

**Not complete. No real comparison has been run, so there is no find-rate result and no cost figure.** Nothing was looked up with a real provider.

| Blocker | What is missing | Who |
|---|---|---|
| Provider access | Test-account keys for the providers to be compared. None are configured on the machine used; staging secrets were not accessed | Owner of provider accounts |
| Sample | 1,000 real people with company domains, from a source Skout may use for this. None exists; none was assembled or invented | Product owner and data protection |
| Spend approval | A named approver and a maximum number of lookups, with the providers' own prices | Budget owner |

## What was found wrong in the tool, and fixed

Checked before anyone pays for a run.

| Problem | Evidence | Fix |
|---|---|---|
| **A "live" run without keys produced invented results.** PAL's registry puts stub providers in where a key is missing; they make answers up. The old engine used them, the new one used nothing | Run with no keys on 200 invented rows reported mode `live`: old company 100%, email 70.5%, phone 78%; new 0% everywhere. With only some keys, the same would happen silently for the other fields | Stubs are removed; a live run is refused for any field either engine has no real provider for |
| A sample of invented people was accepted as live | The committed synthetic sample runs in any mode | Refused: reserved or placeholder domains, repeated people, ids that identify someone, a file kept inside the repository |
| An email that no verifier could check counted as **invalid** for the old engine and **error** for the new | `find-rate-run.test.ts` | "Error" now means for both: every call that could have answered failed |
| A phone where one provider failed and another found nothing counted as **error** (old) and **miss** (new) | same | same |
| Lookups were not counted; there was no limit; a crash lost every paid result | code | Every call is logged as it happens; `--max-calls` is a hard limit; results are saved row by row and `--resume` carries on |
| The reason for an email difference was not recorded | code | Each row records where each engine's address came from and how many were turned down |

Neither waterfall's order, stop rules or validation was changed. The simulated find rates are unchanged by these fixes.

## The two waterfalls

| | Old fixed waterfall (`EnrichmentEngine.enrich`) | New default waterfall (`runColumnWaterfall`, managed order) |
|---|---|---|
| Company | pdl → revenuebase → explorium → coresignal; first that returns anything | same order; first that returns at least one chosen field |
| Email finders | email-intel → hunter → wiza; **stops at the first with an answer, before verification** | same order; **if the address fails verification, tries the next finder** |
| Verification | email-intel → millionverifier → zerobounce → neverbounce (hunter only if none of these); takes the first verdict, even "unknown"; only `valid` counts | same, **plus hunter last**; "unknown" moves on to the next verifier |
| Pattern guess | If no finder has an address, tries `first.last@domain`; kept only if verified `valid` | **none** |
| Phone | datagma → wiza → kaspr → lusha → contactout → cognism; only when lead score > 80; passes the found email | same order; no score gate; email not passed unless mapped |
| Cache | accepts a cached company and email | none |

The new side uses the default managed order in the code. If CustomerOps has changed the order in a deployed environment, the benchmark does not read that.

## Lookup budget

Computed from the engines and a full provider configuration, **without any lookup** (`data/wb2-113-lookup-bounds.json`). One run, 1,000 rows each eligible for every field, both engines:

| Field | Fewest calls (first provider answers) | Most calls (every provider tried) |
|---|--:|--:|
| Company | 2,000 | 8,000 |
| Email (finding and verifying) | 4,000 | 25,000 |
| Phone | 2,000 | 12,000 |
| **All fields** | **8,000** | **45,000** |

- The estimate of about 6,000 lookups per field in #346 assumed three runs with one call per engine and row. Three runs could cost up to **135,000** calls.
- Calls are not charges: each provider bills differently (per call, per found value, per reveal). **No price is known here and none is assumed.** Put the contract rates in a file as `{"hunter:findEmail": <price>, ...}` and pass `--unit-costs`; check the result against the providers' invoices.
- Before running, check each provider account's rate limits, and that its terms allow this comparison.

**Recommended order:** one run of a 100-row subset with `--max-calls 4500` (the most it can cost); read the real calls per provider and the invoices; then approve one full run. Repeat only if the difference is within a point or two.

## Sample: how to build it (not yet built)

- **Source:** records Skout is allowed to send to these providers for this purpose; data protection to confirm the basis. Not scraped, not bought for this without approval, never invented.
- **Size:** 1,000 distinct people, each with a full name and company domain; LinkedIn URL where the source has it. Record the share that has it: it changes what providers can find.
- **Spread:** record counts by region, company size and industry, and draw to match the customers Workbooks is for. Draw at random within those groups, with a recorded seed.
- **Exclude:** anyone who has opted out, been erased or is suppressed; personal (free-mail) domains; Skout staff; duplicates; records older than an agreed age.
- **Protect:** ids such as `row-0001` only. Keep the file outside the repository, with access limited to the person running it, and delete it on an agreed date. Results hold ids, outcomes and provider names, no personal data; do not commit the sample.

## How to run

```bash
cd apps/api
# 1. Checks the sample, lists providers, bounds the calls. Makes no lookup.
npx tsx scripts/find-rate-benchmark.ts plan --sample /secure/sample.csv
# 2. Paid. Refused without an approver, a limit, real keys and an acceptable sample.
npx tsx scripts/find-rate-benchmark.ts run --sample /secure/sample.csv --mode live \
  --approved-by "<name>" --max-calls <approved> --unit-costs /secure/rates.json --out /secure/run-1
# After an interruption: the same command with --resume.
```

CSV columns: `id, full_name, company_domain, company_name, linkedin_url`. `--fields email` compares one field when only its providers are available. The output folder holds `summary.md`, `summary.json`, the per-row outcomes and a line for every lookup. A run that reaches the limit is marked incomplete and can't report the goal as met.

## Results with real providers

| Field | Engine | Eligible | Found | Misses | Invalid | Errors | Find rate | Difference |
|---|---|--:|--:|--:|--:|--:|--:|--:|
| Company | old / new | not run | | | | | | |
| Email | old / new | not run | | | | | | |
| Phone | old / new | not run | | | | | | |

Execution date, environment, providers used, lookups made and cost: **none yet.**

## Simulated run: checks the tool only

**These numbers say nothing about real find rates.** 1,000 invented rows (`data/wb2-113-synthetic-sample-1000.csv`), deterministic fake providers, three identical runs (`data/wb2-113-simulated-summary-v2.json`).

| Field | Old | New | Difference |
|---|--:|--:|--:|
| Company | 58.2% | 58.2% | +0 pts |
| Email | 50.5% | 48.5% | −2.0 pts |
| Phone | 38.4% | 38.4% | +0 pts |

| Email difference (simulated) | Rows |
|---|--:|
| Found by the old engine only, all by its pattern guess | 111 |
| Found by the new engine only | 91 |
| … after turning down an earlier address (a later finder) | 31 |
| … otherwise: the same address, settled by a later verifier after "unknown", or a different answer | 60 |

This corrects the earlier report, which put all 91 down to a later finder.

## Email: what the real run has to answer

The structure allows a gap in either direction. Whether there is one depends on how often a pattern guess verifies, and how often real finders and verifiers give bad or unknown answers. The tool now records both.

- If email is lower and the difference is mostly the pattern guess: the smallest correction is a **verified-only** pattern step at the end of `find_email`. It needs a product decision (what it costs in credits and verifier calls) before it is built. **It has not been added.**
- If the difference is elsewhere (a provider, a verifier, validation), that cause is what to fix.
- Re-run the same sample after any change and keep both results.

## Limits

- The old engine's lead-score gate on phone is opened, so phone compares providers, not what customers got before.
- One sample, one point in time; providers change and cache.
- Find rate counts verified addresses; it does not check that the address belongs to the person.

## Recommendation

**No recommendation on the waterfall can be made yet, and it should not be changed.** Approve the 100-row pilot first: it is the cheapest way to learn the real cost and to see whether the email gap exists.

## Completion

| Item | State |
|---|---|
| Comparison tool, with safeguards for a paid run | done, tested |
| Lookup bound | done |
| Sample methodology | written; sample **not built** |
| Provider credentials, spend approval | **blocked** |
| Live run, per-field results, real costs | **not run** |
| Email difference on real data | **not investigated** |
| WB2-113 | **Not complete** |
