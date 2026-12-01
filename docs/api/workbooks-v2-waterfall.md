# Workbooks V2: provider order, own keys and provider hiding

WB2-041 to WB2-045. **No run engine exists yet** (WB2-050 onwards). It starts a run's cells with the functions below.

## For the run engine

| Step | Call (`apps/api/src/services`) |
|---|---|
| When a run starts | `resolveRunProviderPlan(db, config, workspaceId, runId)`: the provider order, kept on the run |
| When a worker picks up a chunk | `buildRunProviders(db, config, workspaceId, plan)`: adapters with today's keys |
| For each cell | `runWorkbookCell(...)`: the waterfall, and a provider cost event per call |
| To store the answer | `cellFromResult(result)`; never return the result itself |

## Provider order (WB2-044)

The column's `waterfall.steps` are followed in order. `{ source: "skout" }` becomes Skout's managed providers for the operation, in the managed order, leaving out those the server has no key for. `{ source: "own_key", provider }` uses the workspace's key. Disabled steps are left out; a step that can't serve the operation, or whose key isn't connected, is left out and recorded with the reason. Stub adapters are never used.

For `find_email`, found addresses are checked by Skout's verifiers when Skout data is on, and only by the workspace's own verification keys when it is off.

The plan (order, quality rule, maximum credits) is stored in `workbook_runs.provider_plan` the first time and used for the whole run. A key removed mid-run drops its step.

## Managed order (WB2-042)

CustomerOps admin config, kind `workbook_waterfall`, one key per operation, value `{ "providers": [...] }`:

`PUT /api/v1/admin/config/workbook_waterfall/<operation>` with `{ value, reason }` (`admin:admin`, behind the CustomerOps guard). History, rollback and the audit entry (actor, operation, previous and new order) come from the config store. It is read at every run start, so it applies to the next run. **There is no CustomerOps screen for it.**

| Operation | Providers (default order) |
|---|---|
| `find_email` | email-intel, hunter, wiza |
| `verify_email` | email-intel, millionverifier, zerobounce, neverbounce, hunter |
| `find_phone` | datagma, wiza, kaspr, lusha, contactout, cognism |
| `company_data` | pdl, revenuebase, explorium, coresignal |
| `linkedin_profile`, `company_domain` | none: no adapter exists |

## Own keys (WB2-043)

Connected with `PUT /api/v1/integrations/:provider` (screen: Settings → Data providers). Saving, testing and removing an enrichment provider's key needs `workspace:manage`; listing does not. Keys are stored encrypted, and only the last four characters are returned.

A key is tested before it is saved; a refused or untestable-just-now key leaves the stored one as it was. A stored key the provider later rejects on a test is marked `error` and not used by workbooks.

| Provider | Test call | Confirmed in the provider's documentation (2026-11-30) |
|---|---|---|
| Lusha | `GET /v3/account/usage` | Yes, with 401 for a bad key |
| Wiza | `GET /api/meta/credits` | Yes, with 401 |
| NeverBounce | `GET /v4.2/account/info` | Yes; a bad key is answered 200 `auth_failure` |
| Hunter | `GET /v2/account` | Yes, 401 |
| People Data Labs | company enrichment of its own domain (**may use one provider credit**) | Only that a bad key is 401 |
| Datagma | `GET /api/ingress/v1/mine` | Endpoint yes; answer to a bad key no |
| ContactOut | `GET /v1/stats` | Endpoint yes; answer to a bad key no |
| ZeroBounce | `GET /v2/getcredits` | Not from the official page; `Credits: -1` for a bad key from search results |
| MillionVerifier | `GET /api/v3/credits` | **No** |
| Kaspr, Cognism | none | No documented check: saved as `unverified`, shown as not tested, and used |

**No test or adapter has been run against a real provider account.**

## What a browser sees (WB2-045)

A cell says `found_via`: `skout`, `own_key:<provider>` or `cache`. Failures carry a neutral reason (`no_match`, `quality_rule`, `provider_error`, `max_credits`, `missing_inputs`, `no_providers`, `verification_unavailable`). The provider that answered and every attempt's detail are in `internal_provenance`; the run's order is in `provider_plan`. No response selects either. As a second line, cells are cleaned as they are read (`publicCellProvenance`).

There are no Workbooks V2 live updates yet (SSE or WebSocket); when they are added they must send cells through the same function. Server-side records for debugging and margin reporting: `internal_provenance` and `provider_cost_events`.

Outside Workbooks V2, existing enrichment screens and APIs are unchanged, including any that name providers.

## Phone gate (WB2-041)

Workbooks V2 phone columns have no lead-score gate: the waterfall does not take a score. `EnrichmentEngine.enrich`, used by everything else including the old workbooks, keeps `PHONE_SCORE_GATE`.
