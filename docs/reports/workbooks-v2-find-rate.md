# Workbooks V2 find-rate comparison (WB2-113)

PRD Goal 5: find rates match or beat the old fixed waterfall, per field.

## Status

**Not complete. The real comparison has not been run.** No real-provider keys or realistic sample were available, and the synthetic sample used so far (invented names and `.example` domains) cannot produce a meaningful find rate from real providers. What exists and is verified: the benchmark tooling, and a simulated run that checks the tooling and shows one structural difference between the two waterfalls that a real run must settle.

## What was inspected

| | Old fixed waterfall (`EnrichmentEngine.enrich`) | New default waterfall (`runColumnWaterfall`, managed order) |
|---|---|---|
| Company | pdl → revenuebase → explorium → coresignal; first provider that returns anything | same order; first provider that returns at least one chosen field |
| Email finders | email-intel → hunter → wiza; **stops at the first finder with an answer, before verification** | same order; **if the address fails verification, tries the next finder** |
| Verification | email-intel → millionverifier → zerobounce → neverbounce (hunter only if none); takes the first verdict, even "unknown"; only `valid` counts | same order plus hunter last; "unknown" moves on to the next verifier; `valid` counts, catch-all only if the column allows it |
| Pattern guess | If no finder has an address, builds `first.last@domain` (confidence 0.4); kept only if a verifier says `valid` | **none** |
| Phone | datagma → wiza → kaspr → lusha → contactout → cognism; **only when lead score > 80**; passes the found email to providers | same order; no gate; sample-data numbers rejected; email not passed unless mapped |
| Cache | accepts cached company and email | none |

Provider order is the same in both. The differences are stop rules, the pattern guess, and the phone gate. Neither engine's order or validation was changed for this work.

## Method

Code: `packages/pal/src/find-rate.ts` (comparison and counting), `apps/api/scripts/find-rate-benchmark.ts` (sample generator, simulated and live runs, report writer). Tests: `packages/pal/src/find-rate.test.ts`.

- The same rows go through both engines; which engine goes first alternates by row.
- Eligible rows are the same for both, per field: company needs a domain or a name; email and phone need a name and a domain.
- No cached values are given to the old engine. Phone is asked in its own call by both engines with the same inputs, and the old engine's lead-score gate is opened (score 100) so phone compares providers. The gate itself is a difference in the product, not measured here.
- One validity rule: email counts only if verified `valid` (the old engine's pattern guess counts only if it verifies); phone counts if it is not sample data; company counts if at least one usable field came back.
- Per field: eligible, valid found, misses, invalid, provider errors, find rate and the difference in percentage points. Fields are never averaged together.
- Each run repeats three times; all runs are reported.
- `live` mode calls real providers with the server's configured keys and **is charged by the providers**: use a test account and an approved budget. Nothing is billed to a customer.

```bash
cd apps/api
npx tsx scripts/find-rate-benchmark.ts generate --rows 1000 --seed 1 --out sample.csv      # or use your own CSV
npx tsx scripts/find-rate-benchmark.ts run --sample sample.csv --mode simulated --repeats 3 --out ./find-rate-results
npx tsx scripts/find-rate-benchmark.ts run --sample sample.csv --mode live      --repeats 3 --out ./find-rate-results
```

CSV columns: `id, full_name, company_domain, company_name, linkedin_url`.

## Simulated run (checks the tooling only)

Sample: `docs/reports/data/wb2-113-synthetic-sample-1000.csv` (1,000 invented rows, seed 1). Providers: deterministic fakes with fixed hit rates and a verifier that knows each person's true address. **These numbers say nothing about real find rates.** Raw: `docs/reports/data/wb2-113-simulated-summary.json`. Three runs gave identical results.

| Field | Old | New | Difference |
|---|--:|--:|--:|
| Company | 58.2% | 58.2% | +0 pts |
| Email | 50.5% | 48.5% | **−2.0 pts** |
| Phone | 38.4% | 38.4% | +0 pts |

On email, 111 rows were found only by the old engine (all by its pattern guess, which the new waterfall does not have) and 91 only by the new one (a later finder after the first finder's address failed verification). The net depends on how often real finders return unverifiable addresses and how often a pattern guess verifies, which only real data can say.

## What this means for WB2-113

- The tooling works and is tested, including that it reports a regression per field with the rows involved.
- The acceptance criterion (new ≥ old in every field on a real 1,000-row sample) is **unverified**.
- If the real run shows the same email gap, the smallest correction would be a verified-only pattern-guess step at the end of the new `find_email` waterfall. That is a product decision (credit rules, and the PRD's "no new providers" non-goal does not cover it), so it has not been made. The correction would be re-run on the same sample and both results kept.

## Needed to finish

1. Approved provider test keys and budget for about 6,000 lookups per field (2 engines × 3 runs).
2. A 1,000-row sample of real, consenting-safe people and companies that providers can actually find.
3. Run `live` mode, record results here, and apply the correction above only if a field regresses.
