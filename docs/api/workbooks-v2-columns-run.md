# Workbooks V2: AI columns, formulas and actions

WB2-060 to WB2-066. Runs work as described in [`workbooks-v2-runs.md`](workbooks-v2-runs.md) (preview, start with its token, pause, resume, cancel, waiting on other columns, live updates, notifications). Everything runs only when a person starts it; adding rows starts nothing. AI and action columns reserve and charge **no Data Credits**, so unlike enrichment runs they also work where the credit reservation system doesn't support workbooks yet.

## Routes added or changed

Under `/api/v1/workbooks-v2`.

| Method and path | Needs | Answer |
|---|---|---|
| `GET /:id/ai-templates` | `enrichment:read` | the five templates, with the workbook's columns filled into their slots |
| `POST /:id/ai-test` `{ columnId \| config, rowIds? }` | `enrichment.run` | answers for up to 3 rows; 20 calls a minute |
| `GET /:id/crm-targets/:provider/:object` | `enrichment.run` | writable CRM fields and the required ones |
| `POST /:id/runs/preview`, `POST /:id/runs` | `enrichment.run` | now for AI and action columns too |
| `POST /:id/crm-push` | `enrichment.run` | the same as `POST /:id/runs`, for a Push to CRM column (was `501`) |

Preview adds `aiActions: { expected, available, premium: { expected, available } }` and, for actions, `actionTarget`. Run adds `aiActionsUsed`. Start errors added: `422 ACTION_UNAVAILABLE`, `CRM_CONNECTION_REQUIRED`, `CRM_PROVIDER_UNAVAILABLE`, `INVALID_CRM_MAPPING`, `AI_ALLOWANCE_REQUIRED`; `503 AI_UNAVAILABLE`. Action starts take `confirmationToken` for more than 100 rows. Start errors for actions also include `422 WEBHOOK_URL_NOT_ALLOWED`, `CONFIRMATION_REQUIRED`, `CONFIRMATION_INVALID`, `CONFIRMATION_EXPIRED`; `409 CONFIRMATION_USED`, `CONFIRMATION_STALE`.

## AI columns

- Settings: `{ prompt, output, webResearch, template?, condition? }`. The prompt refers to columns by `{{<columnId>}}` or `{{<columnId>.<field>}}`, inserted by a column picker; templates arrive with them filled in.
- A row needs a value in every referenced column (`needs_input`), must meet the condition and must not be suppressed.
- Values go to the model inside `<value>` tags, with the instruction to treat them (and web content) as data. This lowers, and does not remove, the risk that text in a cell steers the answer.
- The answer must match `output`: non-empty text up to 10,000 characters; a finite number; yes or no; one of the options; or every named field with its type. A fields answer is stored as one object in the column's cell, read elsewhere with `field`.
- Anything else is a cell error (`ai_invalid_output`). A request that fails because of a timeout, 408, 429 or 5xx is asked twice more (waiting at least as long as `Retry-After` says, up to 10 minutes), then `ai_failed`. The same failures are recognised when OpenRouter reports them inside a 200 response.
- The run **pauses**, with the reason, when nothing will work until someone fixes the server: no key, 401, 402 (without `Retry-After`), 403, or a model that doesn't exist (404, or 400 naming the model). A 403 for one flagged input fails only that row.
- Model: OpenRouter, `AI_MODEL` (default `openai/gpt-4o-mini`; blank means the default).
- **Web research** adds OpenRouter's web search (`plugins: [{ id: "web", max_results: 5 }]`, with our own `search_prompt`: the default one asks the model to add links to its reply). The cell has `details.sources` (addresses) and `details.citations` (`{ url, title? }`), at most 10, plain `http(s)` only; page text is not kept. `verification` is `web_research` when pages came back and `model_only` when the search returned none (`details` is then present and empty). The row's values in the prompt reach the search provider.
- Failures are logged with the HTTP status, OpenRouter's error type and the model only. No key, prompt, row value or provider message is logged or returned.

### Configuration and cost

| Setting | Meaning |
|---|---|
| `OPENROUTER_API_KEY` | Required. `OPEN_ROUTER_API_KEY` is an alias. When it is unset or `replace-me`, the server falls back to `OPENAI_API_KEY`, which must then hold an OpenRouter key. In AWS it comes from the enrichment providers secret |
| `AI_MODEL` | Optional. An OpenRouter model id that honours `response_format: json_object` |
| `ENRICHMENT_AI_TIMEOUT_MS` | Time limit without research (default 15 s). Research allows 60 s; Test on 3 rows 25 s |
| `limits.premium_ai_actions_monthly` (workspace entitlement) | Research is off until set above 0. CustomerOps sets it like other entitlements |

Without a key nothing is faked: preview shows AI as unavailable, starting a run or a test answers `503 AI_UNAVAILABLE`, and a run already going pauses.

Cost: a research row is a completion **plus a web search**. OpenRouter's search price depends on the engine it picks for the model: for OpenAI, Anthropic, Perplexity and some other models it uses the provider's own search, priced by that provider; otherwise Exa, listed at about $0.007 a request for up to 10 results (checked 2 December 2026; check again before enabling research widely).

### Smoke test against the real provider

Off by default; CI never runs it. It makes two completions and one web search, charged to the key, and sends only a made-up question:

```bash
cd apps/api
WORKBOOK_AI_SMOKE=1 OPENROUTER_API_KEY=<a test key with a small credit limit> npx vitest run src/services/workbook-ai.smoke.test.ts
```

Set `AI_MODEL` to try the model you will deploy. Don't put the key in a file that is committed.

**Verified against the real provider: not yet.** Requests and replies are tested with mocked HTTP written from OpenRouter's documentation.

### Allowance

- One **AI action** per row answered, from `limits.ai_actions_monthly`. A researched answer (including one whose search returned no pages: the search was made) also uses one **premium AI action** from `limits.premium_ai_actions_monthly`, which is **0 unless set for the workspace**, so research is off until then. CustomerOps sets it like other entitlements.
- Counted once per row when it is first asked, however often it is retried, and **given back** unless a valid answer is stored: failure, invalid answer, cancel, suppression or deleted row. An answer equal to the cell's current value on a confirmed re-run is charged.
- A run pauses with the reason when the month's allowance runs out.
- Not given back: rows in flight when their column is deleted (at most 5).

### Test on 3 rows

The first three rows (workbook order, among the first 2,000) that have their inputs, meet the condition and are not suppressed. It writes no cell, creates no run, starts nothing downstream, and uses allowance only for valid answers. Each request must answer within 25 s.

## Formulas

`packages/shared/src/workbook-formula.ts`, copied unchanged into the frontend; both run `workbook-formula.vectors.json`, which carries the file's hash.

- Functions: `extract_domain`, `split_name`, `join`, `change_case`, `trim_clean`, `find_replace`, `if_then_else`, `number_format`, `date_part` (weekday 1 = Monday), `first_non_empty`, `regex_extract`. Settings are data; nothing is evaluated as code.
- Limits: 10,000 characters a value; pattern 200 characters, counts to 100, 2,000 compiled instructions, 1,000,000 matcher steps a cell. **The time limit is a step budget**, so the browser and server stop at the same point.
- Patterns run on the engine's own matcher, linear in pattern × text. **Not supported: backreferences, lookarounds, flags other than ignore-case, `\p{…}`.** Saving such a pattern is now refused. Capture groups inside a repeated group can differ from JavaScript's.
- Errors are cells in `error` state with `formula_<code>` and a `reason`.
- The server stores results for every row, in the transaction that changes an input: rows added, edited, pasted or imported, run results, column changes, erasure. Adding or changing a formula column works through all rows in that request (100,000 rows with two formulas: 4.7 s on a 2-CPU database).
- A run of a column that reads a formula waits for the runs of whatever the formula reads.
- **Old `derived` columns:** `derivedTemplateToJoin` converts a template to a join. A join skips an empty column; the old column failed the row. Archived workbooks are untouched; converting them (MIG-1 to MIG-3) is not part of this.

## Actions

One row at a time. Each row ends as done (`found`, with a value saying what happened), `skipped` or `needs_input` with a reason, or `error`. In run counts, `found` means done. A re-run needs no confirmation and does not undo a done cell; a later skip or error leaves it. Each thing done writes an audit entry (`workbook.action.*`). An unexpected failure on one row is retried, then recorded on that row; the others carry on.

### Add to sequence

Settings `{ sequenceId, emailColumn, condition? }`. Needs `sequences:send` too. The sequence must be active and have steps (otherwise the start is refused or the run pauses).

| Row | Result |
|---|---|
| no email / not an address | `needs_email` / `invalid_email` |
| ever enrolled in this sequence, under any record of the address | `already_enrolled` |
| suppressed, opted out or marked do-not-contact | `suppressed` |
| address hard-bounced, or failing the send-eligibility check | `hard_bounce`, `ineligible` |
| **no email consent on record** | `no_consent`: the contact gate (`canContact`, outreach), as for other sends |
| the workspace's subscription bill is unpaid | the run pauses |
| Skout holds the linked person under another address and none fits | `email_mismatch` |
| otherwise | enrolled through the existing sequence service |

The enrolment, the row link and the row's result are one transaction; the first step is queued just before it commits. The "prospect.enrolled" webhook is sent after, best effort.

### Add to Skout list

Settings `{ listId, inputs?, condition? }` (identity columns default to those named or typed as email, name, company or LinkedIn). An existing prospect is used when the row is linked to one, or its LinkedIn profile or email is known; otherwise one is created with an id derived from the profile or address, so repeats can't duplicate it. Existing prospects' details are not changed. `already_in_list` is a skip. A name alone is `needs_identity`. A workbook links a prospect to one row; a second row for the same person names it in the cell only.

### Push to CRM

**HubSpot and Pipedrive.** Salesforce has no connector in Skout: its columns can't be run (`CRM_PROVIDER_UNAVAILABLE`).

- Settings `{ provider, object, mapping, condition? }`. The mapping must include the key: `email` for contacts in both; `domain` for HubSpot companies, `name` for Pipedrive organizations (Pipedrive has no domain field). Pipedrive also needs `name` mapped for people, which it requires; a row with no name is skipped (`needs_name`) when it would create a person.
- HubSpot uses the workspace's HubSpot connection. Pipedrive uses the API token saved in Settings → Integrations; it is sent in a header only. Pipedrive fields holding ids or options (organization, owner, single and multiple choice) are not offered.
- A row imported from the same CRM account and object updates that record; if it is gone, `crm_record_missing` (no replacement is made).
- Other rows: the record this workspace last pushed for the key, else the CRM's exact search (several matches: `ambiguous_match`), else a new record.
- The key is claimed before creating. If the answer is lost, later tries search; while the record isn't visible they report `creation_unconfirmed` for 15 minutes rather than create again.
- Empty values are not sent, so a push never blanks a field.
- 429 and 5xx are retried; 401 marks the connection for reconnection and pauses; 403 pauses; other refusals are `crm_rejected`. HubSpot's messages are never stored or shown.
- **Companies need the `crm.objects.companies.write` scope**: add it to the HubSpot app, set `HUBSPOT_COMPANY_WRITE_SCOPES=true`, and reconnect.

### Send to webhook (WB2-065)

Settings `{ url, columns: [{ columnId, field? }], condition? }`. One `POST` for each row, one row at a time:

```json
{ "event": "workbook.row", "workbookId": "…", "columnId": "…", "runId": "…", "rowId": 1, "data": { "Name": "Ada", "Company.headcount": 40 } }
```

`data` holds only the chosen columns, by name (a repeated name gets ` (2)`); an empty value is `null`; a row with every chosen value empty is `needs_input`. Headers: `Content-Type`, `User-Agent: Skout-Webhook/1.0`, `X-Skout-Event`, and `Idempotency-Key`, the same for every try of a row in one run and different in the next run. **Requests are not signed** and carry no secret of Skout's. Whether they should be, who may save an address, and which ports are allowed are open decisions: [`../security/workbooks-v2-webhook-decisions.md`](../security/workbooks-v2-webhook-decisions.md).

**Address safety (SEC-6)**, with the guard and sender the public API's webhooks use (`webhook-url-guard.ts`, `guarded-post.ts`):

- HTTPS only; no user or password; no local or internal names; malformed host names refused.
- Private, loopback, link-local, metadata (including Azure's `168.63.129.16`), carrier-grade NAT, multicast, reserved and IPv6 transition ranges refused, in every written form.
- Checked when saved and when a run is previewed or started (every address the name resolves to), and again **inside each connection's own DNS lookup**, so the address checked is the address connected to. A name that can't be resolved at save or preview is left to that last check.
- A new connection for every request; redirects are not followed; 5 s to connect, 10 s in all; at most 16 KB of an answer is read, then the connection is closed. Any port is allowed.
- The address is never logged or put in an error. Whoever may edit a workbook sees it; viewers see only its origin. Activity and audit entries name the origin at most.

| What happened | Row | Sent again by the run? |
|---|---|---|
| 2xx | done, `Sent` | no |
| never connected (DNS, refused, TLS, connect timeout) | `webhook_unreachable` | yes, 3 tries |
| 429 or 503 | `webhook_busy` | yes, 3 tries |
| address refused at connection | `webhook_blocked_address` | no |
| 3xx | `webhook_redirect` | no |
| other 4xx | `webhook_rejected` | no |
| other 5xx | `webhook_server_error` | no: it may have been processed |
| no answer after connecting, or the worker stopped mid-request | `webhook_unconfirmed` | no: it may have arrived |

Running the failed rows again is a person's choice and sends new requests. Delivery is therefore at most once for each row in a run unless the receiver itself answered 429 or 503.

## Confirming large actions (WB2-066)

Every action preview has:

```
confirmation: { required, summary, rows, exact, skipped: [{ code, reason, rows }], token?, expiresAt? }
```

- `summary`: `Enrol 4,210 people in "Q1 Founders".`, `Add 850 prospects to "Enterprise Leads".`, `Push 1,250 contacts to HubSpot.`, `Send 1,500 rows to the configured webhook.` (`actionTarget` holds a webhook's origin.)
- `rows` is what the action would be performed on, after the same skip rules execution applies: missing values, conditions, suppression and opt-outs; for sequences also invalid or mismatched addresses, already enrolled, bounces, consent and repeats within the run; for lists identity, membership and repeats; for CRM invalid addresses, nothing to push and missing match key. A bad mapping or missing connection refuses the preview.
- `exact: false` ("up to") when rows are still waiting on another column, or a sequence's send-eligibility service is configured (it is asked only at sending). A destination can still refuse a row it is sent.
- **Required when the run targets more than 100 rows** (`rows.selected`, skipped ones included). The start must send `token` as `confirmationToken`.
- A token works once, for 15 minutes, for the person it was shown to, on that workbook and column, for exactly the plan shown (rows, order, values, linked records, settings, target, CRM account, skip decisions). Only its hash is stored; a new preview ends earlier ones. A start that fails spends nothing.
- The run does only what was confirmed: rows counted as skipped stay skipped, and a row whose values changed afterwards is skipped (`changed_since_confirmation`). Rows that were waiting are the exception: their values didn't exist yet. Opt-outs, permissions and each action's rules are checked again immediately before every row.
- Who confirmed, the sentence, the count and the run are kept (`workbook_action_confirmations`, and the `workbook.run.started` activity entry).

Large action previews ask Skout's records a few questions per 500 rows: 4,210 rows previewed in under 0.4 s on a laptop. Rows already linked to prospects are looked up one by one and take longer.

