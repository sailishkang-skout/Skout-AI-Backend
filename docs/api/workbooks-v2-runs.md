# Workbooks V2: running columns

WB2-046, WB2-047, WB2-048, WB2-050 to WB2-056. This page describes enrichment runs and what every run shares; formulas are never run.

> **Enrichment runs do not start in production** (AI and action runs do: see [`workbooks-v2-columns-run.md`](workbooks-v2-columns-run.md)). Credits are reserved through `WorkbookCreditHolds`, whose only implementation is a stand-in that refuses to run in production (see [`workbooks-v2-billing.md`](workbooks-v2-billing.md)). Until the shared reservation system supports workbooks, starting or resuming an enrichment run answers `503 RUNS_UNAVAILABLE` there. Previews work everywhere.

## Routes

Under `/api/v1/workbooks-v2`. Reading needs `enrichment:read`; the rest need `enrichment.run`.

| Method and path | Body | Success | Errors besides 401/403/404/422 validation |
|---|---|---|---|
| `GET /:id/columns/input-suggestions?operation=` | | `200 { data: { inputs, ambiguous } }` | |
| `POST /:id/runs/preview` | `{ columnId, scope?, rowIds? }` | `200 { data: Preview }` | `422 COLUMN_NOT_RUNNABLE`, `INVALID_COLUMN_CONFIG` |
| `POST /:id/runs` | the same, `previewToken`, `confirmOverwrite?` and `allowPartial?` | `202 { data: Run }` | `409 PREVIEW_STALE` (with `details.preview`), `RUN_ALREADY_ACTIVE`; `422 PREVIEW_REQUIRED`, `NOTHING_TO_RUN`, `NO_PROVIDERS`, `OVERWRITE_CONFIRMATION_REQUIRED` (with `details.preview`), `DEPENDENCY_CYCLE`; `501` AI and action columns; `503 RUNS_UNAVAILABLE` |
| `GET /:id/runs`, `GET /:id/runs/:runId` | | `200 { data }` (latest 50) | |
| `POST /:id/runs/:runId/pause`, `resume`, `cancel` | `{}` | `200 { data: Run }` | `409 RUN_STATE_CONFLICT`; resume `503` |
| `GET /:id/changes?cursor=&wait=` | | `200 { data: Changes }` | `403 ACCESS_REVOKED`; `429 TOO_MANY_SUBSCRIPTIONS` |
| `GET /:id/events?cursor=` | | `200` event stream | `429 TOO_MANY_SUBSCRIPTIONS` |

`scope`: `all` (default), `empty`, `failed`, `selected` (with `rowIds`, up to 10,000), `first10`.

```
Preview = { columnId, scope,
  rows: { selected, toRun, waiting, fromCache, rerun, skipped: { missingInput, condition, suppressed, maxCredits, alreadyFilled } },
  missingInputs: [{ reason, rows }],
  dataCredits: { max, typical, hitRate, perValue: { skout, ownKey }, available },
  aiActions: { expected }, requiresConfirmation, sourcesAvailable, previewToken }
Run = { id, columnId, scope, status, pauseReason, rows, counts: { queued, running, found, notFound, skipped, error, cancelled },
  maxCredits, creditsUsed, createdAt, startedAt, finishedAt }
```

- `max` is the sum, over rows that will call a provider, of the dearest price among the column's sources that its maximum credits allow. A run is stored with that maximum and never reserves past it.
- `typical` is `max` times the share of values found in the workspace's last 30 days of this operation; `null` with fewer than 20 results.
- Scopes are resolved by the server, in workbook order. `empty` leaves out cells holding a value (blank text is not one); `failed` is cells in the `error` state; `selected` rows must all belong to the workbook (`404` otherwise).
- `previewToken` covers the rows chosen and their inputs, the column settings, prices and provider order. Starting recomputes it; any difference starts nothing.

- `allowPartial: true` is for a person who was shown that the balance doesn't cover the maximum and chose to run what it does cover: each chunk then reserves only the first rows whose maximums fit in the available balance, in order, and the run pauses ("Not enough Data Credits") at the first that doesn't. Without it a chunk the balance can't cover pauses the run before any of its rows. Resuming keeps the choice.

`GET /workbooks-v2/data-sources` (`enrichment:read`) lists, for each enrichment operation, the workspace's own connected provider keys that can serve it (`{ provider, name }`), for ordering a column's sources. Skout's providers are never listed.

## How a row is decided

1. **Inputs** (WB2-047). The column's `config.inputs` names columns by id. Blank values and values flagged invalid are missing: the cell is `needs_input` with a code such as `needs_company_domain` and `reason: "Needs: company domain"`. Renaming a column changes nothing; deleting or retyping one in use is refused by the columns API.
2. **Only run if** (WB2-048). `config.condition = { match: "all" | "any", rules }`, each rule a comparison or one group of comparisons (`all` is AND, `any` is OR). Not met: `skipped`, `condition`. "Is empty", "is not", "does not contain" and "is not in" hold for an empty cell; the others don't.
3. **Suppression**: `skipped`, `suppressed`; checked again at the chunk and immediately before each call.
4. **Reuse** (WB2-046): for rows linked to a prospect, a value found or verified within 30 days, for the same person, in the same workspace, passing the column's quality rule: `found_via: "cache"`, free. A row edited to describe someone else gets nothing. If the lookup fails the row runs as usual.
5. **Maximum credits**: if no source fits, `skipped`, `max_credits`.

Inputs and conditions are judged again when the row's turn comes, so a row edited after the start can only be skipped, never cost more.

## Running filled cells again (WB2-053)

When `rows.rerun` is above zero the start needs `confirmOverwrite: true`; without it nothing is created. A cell keeps its value until a different one is found, and only then is anything charged. No value, an error, or the same value (ignoring case and surrounding spaces; phone numbers by their digits) changes nothing and costs nothing. A cell filled after an unconfirmed start is skipped without a lookup. **Cell history is not kept**: Workbooks V2 has nowhere to record previous values, so a replaced value is gone.

## Columns that read other columns (WB2-054)

A column depends on the columns named by its `inputs` and `condition`.

- A row whose dependency has an unfinished run (queued, running or paused) for that row is previewed as `waiting`, counted in the maximum, and shown as a `queued` cell. It runs as soon as that row of the other run is done; other rows and unrelated columns carry on. Reuse is checked at that point.
- An input that never arrives leaves the row `needs_input`; a condition that then fails leaves it `skipped`.
- A run with only waiting rows checks again every 2 s, or every 30 s while what it waits for is paused. Cancelling the other run lets the rows be judged on what their cells hold. Waiting is worked out from stored rows, so it survives restarts.
- `DEPENDENCY_CYCLE`: a column depending on itself through others (the columns API also refuses to save one), or a start that an unfinished run, holding older settings, would end up waiting on.
- Starting a column does not start the columns it reads.

## Following changes (WB2-055)

Start from the `cursor` that `GET /:id/rows` and `POST /:id/rows/query` return, then follow either route. Both need `enrichment:read` in the workbook's workspace.

```
Changes = { cursor, resync, cells: [{ rowId, columnId, cell | null }], runs: [Run] }
```

- `cell` has the same shape as in the rows routes (no provider names or internal data); `null` means there is no cell now. `runs` are the unfinished ones and those that ended in the last 10 minutes.
- Pass each answer's `cursor` into the next request. A change is never skipped; applying one twice is harmless.
- `resync: true` (more than 1,000 changes, a cursor older than 24 h, or one the server didn't write): reload the rows and continue from the new cursor.
- Only changes made by runs are published. Edits, imports and deletions made by people are not.
- **`/changes`** (use this by default): `wait` (0 to 25 s) holds the request until there is news. It works behind API Gateway and other buffering proxies.
- **`/events`**: server-sent events `changes` (`id` is the cursor, so `Last-Event-ID` resumes), `reconnect` after about a minute, and `closed` (`reason: access | not_found`). Heartbeat every 10 s. Needs a proxy that does not buffer; AWS API Gateway HTTP APIs do. A browser `EventSource` cannot send an `Authorization` header, so use `fetch`.
- Changes are looked for every 750 ms. Access (feature switch, membership, permission) is checked on arrival, before changes are handed over, and every 5 s.
- Limits: 240 requests a minute for each token, 10 held open for each person on each API instance. Each open subscription queries the database about once a second; this has not been load tested.

## Notifications (WB2-056)

When a run completes or is cancelled, its starter gets one in-app notification (`type: workbook.run.finished`, `entityType: workbook_run`, `entityId: <workbookId>:<runId>`) with found, not found, skipped, errors and credits used. If the run took more than 10 minutes from its first processing to its end, an email with the same summary and a link goes too, unless their notification preference for this type (or `*`) is `in_app` or `sms`. Email is therefore **on by default** (product decision, 4 December 2026); people turn it off and on in Settings → Notifications, and each email links there. A failed run is reported the same way.

- Sent by the worker and, for anything missed, its sweep (runs that ended in the last day). What was sent is stored on the run.
- A failed send is tried 3 times. A process that dies while sending is not retried, so an email can be lost but not duplicated.
- Nothing in the engine marks a run `failed` today (problems pause it); a run stored as `failed` is reported as such.
- Slack and Teams are not used. The email's link opens `/app/enrichment/workbooks-v2?workbook=&run=`, which the app sends on to the workbook with the run shown; the in-app notification links there too.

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
