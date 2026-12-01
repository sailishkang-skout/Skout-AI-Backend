# Workbooks V2: running columns

WB2-046, WB2-047, WB2-048, WB2-050, WB2-051. Enrichment columns only; AI, formula and action columns can't be run yet.

> **Runs do not start in production.** Credits are reserved through `WorkbookCreditHolds`, whose only implementation is a stand-in that refuses to run in production (see [`workbooks-v2-billing.md`](workbooks-v2-billing.md)). Until the shared reservation system supports workbooks, starting or resuming a run answers `503 RUNS_UNAVAILABLE` there and the worker doesn't start. Previews work everywhere.

## Routes

Under `/api/v1/workbooks-v2`. Reading needs `enrichment:read`; the rest need `enrichment.run`.

| Method and path | Body | Success | Errors besides 401/403/404/422 validation |
|---|---|---|---|
| `GET /:id/columns/input-suggestions?operation=` | | `200 { data: { inputs, ambiguous } }` | |
| `POST /:id/runs/preview` | `{ columnId, scope?, rowIds? }` | `200 { data: Preview }` | `422 COLUMN_NOT_RUNNABLE`, `INVALID_COLUMN_CONFIG` |
| `POST /:id/runs` | the same and `previewToken` | `202 { data: Run }` | `409 PREVIEW_STALE` (with `details.preview`), `RUN_ALREADY_ACTIVE`; `422 PREVIEW_REQUIRED`, `NOTHING_TO_RUN`, `NO_PROVIDERS`; `501` AI and action columns; `503 RUNS_UNAVAILABLE` |
| `GET /:id/runs`, `GET /:id/runs/:runId` | | `200 { data }` (latest 50) | |
| `POST /:id/runs/:runId/pause`, `resume`, `cancel` | `{}` | `200 { data: Run }` | `409 RUN_STATE_CONFLICT`; resume `503` |

`scope`: `all` (default), `empty`, `failed`, `selected` (with `rowIds`, up to 10,000), `first10`.

```
Preview = { columnId, scope,
  rows: { selected, toRun, fromCache, rerun, skipped: { missingInput, condition, suppressed, maxCredits, alreadyFilled } },
  missingInputs: [{ reason, rows }],
  dataCredits: { max, typical, hitRate, perValue: { skout, ownKey }, available },
  aiActions: { expected }, sourcesAvailable, previewToken }
Run = { id, columnId, scope, status, pauseReason, rows, counts: { queued, running, found, notFound, skipped, error, cancelled },
  maxCredits, creditsUsed, createdAt, startedAt, finishedAt }
```

- `max` is the sum, over rows that will call a provider, of the dearest price among the column's sources that its maximum credits allow. A run is stored with that maximum and never reserves past it.
- `typical` is `max` times the share of values found in the workspace's last 30 days of this operation; `null` with fewer than 20 results.
- `previewToken` covers the rows chosen and their inputs, the column settings, prices and provider order. Starting recomputes it; any difference starts nothing.

## How a row is decided

1. **Inputs** (WB2-047). The column's `config.inputs` names columns by id. Blank values and values flagged invalid are missing: the cell is `needs_input` with a code such as `needs_company_domain` and `reason: "Needs: company domain"`. Renaming a column changes nothing; deleting or retyping one in use is refused by the columns API.
2. **Only run if** (WB2-048). `config.condition = { match: "all" | "any", rules }`, each rule a comparison or one group of comparisons (`all` is AND, `any` is OR). Not met: `skipped`, `condition`. "Is empty", "is not", "does not contain" and "is not in" hold for an empty cell; the others don't.
3. **Suppression**: `skipped`, `suppressed`; checked again at the chunk and immediately before each call.
4. **Reuse** (WB2-046): for rows linked to a prospect, a value found or verified within 30 days, for the same person, in the same workspace, passing the column's quality rule: `found_via: "cache"`, free. A row edited to describe someone else gets nothing. If the lookup fails the row runs as usual.
5. **Maximum credits**: if no source fits, `skipped`, `max_credits`.

Inputs and conditions are judged again when the row's turn comes, so a row edited after the start can only be skipped, never cost more.

| Operation | Reused from |
|---|---|
| Find work email, find phone | stored contact data ("From your Skout data"), earlier workbook results |
| Verify email | a stored verdict on the same address, earlier workbook results |
| Company data | stored company results, earlier workbook results |
| LinkedIn profile, company domain | earlier workbook results only: nothing else stores them with a date |

A stored phone number doesn't say whether it is mobile or direct, so it is reused only by columns that accept either.

## The engine (WB2-050)

Queue `skout-workbook-v2-run` (`workbook-run.queue.ts`), beside the old workbooks' queue, which is unchanged. One job does one chunk of 100 rows, five at a time, and queues the next.

- A start writes every chosen row to `workbook_run_rows` with its ceiling, and the column settings, prices and provider order to the run. All are used for the whole run.
- A worker holds a 5-minute lease, renewed every 30 s. A sweep every minute queues runs nobody holds.
- Per row: the provider answer is stored, then **one transaction** charges it, writes the cell and marks the row done. A stopped worker therefore never leaves a charge without a value or charges twice. A provider can be called twice only for rows whose answer had not been stored when the worker stopped (at most the 5 in flight).
- A row that has been tried 5 times without finishing is recorded as an error, uncharged.
- A re-run replaces a value only with a different found value, and charges only then.
- Pause stops before the next row; a stored answer is delivered on resume without another call. Cancel keeps finished cells and releases the rest. A provider call already under way when either happens is not charged.
- A run pauses with its reason when the wallet or a monthly limit doesn't cover a chunk, the subscription is restricted, Workbooks V2 is off, or its starter may no longer run columns.

### Provider rate limits

Calls a minute per credential: `WORKBOOK_PROVIDER_RATE_PER_MINUTE` (default 300), per provider `WORKBOOK_PROVIDER_RATE_LIMITS` (JSON, e.g. `{"hunter":15}`). Shared through Redis. **The defaults are not any provider's real limit; set them before use.** A `429` from a provider delays the row (30 s, then 60 s) up to three tries.

## Performance

100,000 rows, Postgres limited to 2 CPUs, a laptop, provider answering at once: preview 3.9 s; start 6.5 s (it holds the workbook's lock, so edits wait); 10.3 ms of Skout processing per row (target 50 ms).
