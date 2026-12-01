# Public API threat model (PAPI-112)

Linked from `docs/threat-model-auth.md` section 6. Scope: `/api/public/v1`, API keys, the add-on, credits,
webhooks and the docs at `www.skoutai.io/docs/api`. Requirements: public API PRD section 9.

Paths are under `apps/api/src/` unless they start with `packages/`, `deploy/` or `website/` (the separate
Website repository). **Gap** means a control that no automated test proves, or a control that is missing.

## P-1 Key leak

- **How:** a customer commits a live key to a public repository, or it ends up in a log or a ticket.
- **Controls:**
  - Only an HMAC of the key is stored; the key is shown once (`services/public-api-keys.service.ts`).
  - Keys are removed from logs (`packages/observability/src/redact.ts`).
  - Every key expires within 90 days. A key and a workspace can have credit caps (`services/api-limits.service.ts`)
    and a key can have an IP allowlist (`plugins/public-api-auth.ts`).
  - GitHub reports a leaked key and it is revoked, audited and emailed to the owners
    (`routes/github-secret-scanning.routes.ts`, `services/api-key-leak.service.ts`).
  - A revoked key stops working on every instance within 5 seconds (`lib/public-key-cache.ts`).
- **Tests:** `services/public-api-keys.service.test.ts`, `plugins/log-redaction.test.ts`,
  `packages/observability/src/redact.test.ts`, `services/api-limits.service.test.ts`,
  `routes/github-secret-scanning.routes.test.ts`, `lib/public-key-cache.test.ts`.
- **Remaining risk:** a leak outside GitHub is found only by a spike alert or the customer. Until the partner
  application is accepted, GitHub sends no reports.

## P-2 Key guessing

- **How:** an attacker tries keys until one works.
- **Controls:** 256 random bits per key; the same error for an unknown prefix and a wrong secret, with a
  constant-time compare (`services/public-api-keys.service.ts`, `lib/api-key-crypto.ts`); an IP that fails 20 times
  in a minute is blocked for 15 minutes, on this path only (`lib/failed-auth-limiter.ts`).
- **Tests:** `services/public-api-keys.service.test.ts`, `plugins/public-api-auth.test.ts`.
- **Remaining risk:** many IPs together are not blocked, which 256 bits makes harmless. **Gap:** no test measures the
  response time of an unknown prefix against a wrong secret.

## P-3 Scraping

- **How:** a customer, or someone with their key, copies the database.
- **Controls:** per-key rate limits (`lib/public-rate-limit.ts`) and daily quotas (`lib/api-quota.ts`,
  `services/api-limits.service.ts`); every result costs credits; no live keys for trial workspaces
  (`services/public-api-addon.service.ts`); the abuse dashboard and a spike alert at 5 times the 7-day average
  (`services/cops-api-abuse.service.ts`, `services/api-spike-alert.service.ts`); accepting the API terms is required.
- **Tests:** `lib/public-rate-limit.test.ts`, `services/api-limits.service.test.ts`,
  `public-api/plugin.test.ts`, `routes/cops-api-abuse.routes.test.ts`, `routes/developer-api-addon.routes.test.ts`.
- **Remaining risk:** a paying customer who stays under their quota. Terms and manual review are the only control.

## P-4 SSRF through webhooks

- **How:** a customer points a webhook at an internal address, or at a name that later resolves to one.
- **Controls:** https only, private addresses refused when saved, and the resolved address checked again on the real
  connection; redirects are not followed (`services/webhook-url-guard.ts`).
- **Tests:** `services/webhook-url-guard.test.ts`.
- **Remaining risk:** none known in the application. The network does not also block it.

## P-5 Billing fraud

- **How:** parallel calls overspend a balance; a retry, a failure or a race gives free data; a price is changed
  without authority.
- **Controls:** credits are held before the work and committed once (`services/api-credits.service.ts`,
  `packages/db/src/credit-ledger.ts`); the ledger is append-only; nightly reconciliation raises an alert
  (`workers/credit-reconciliation.worker.ts`); prices need Skout staff and a reason, and are audited
  (`routes/cops-api-prices.routes.ts`, `routes/cops-public-api-gate.ts`).
- **Tests:** `services/api-credits.service.test.ts`, `packages/db/src/credit-holds.test.ts`,
  `packages/db/src/credit-reconciliation-api.test.ts`, `workers/credit-reconciliation.worker.test.ts`,
  `routes/cops-api-prices.routes.test.ts`.
- **Remaining risk:** a staff account with Ops access can set a price to 0. It is audited and needs no second person.

## P-6 Replay

- **How:** a captured request, webhook or leak report is sent again.
- **Controls:** TLS; an `Idempotency-Key` on every billable POST, kept per workspace, replays the saved answer for
  free (`public-api/idempotency.ts`); webhooks sign a timestamp (`workers/webhook-delivery.worker.ts`); a replayed leak
  report finds the key already revoked (`services/api-key-leak.service.ts`).
- **Tests:** `public-api/plugin.test.ts`, `public-api/tenant-isolation.test.ts`, `workers/webhook-signature.test.ts`,
  `routes/github-secret-scanning.routes.test.ts`.
- **Remaining risk:** the customer must check the webhook timestamp themselves; the docs show how.

## P-7 Enumeration and cross-tenant access

- **How:** workspace A guesses ids, or uses A's key, to read or bill workspace B.
- **Controls:** the workspace comes only from the key, and `workspace_id` in a request is refused
  (`public-api/pipeline.ts`); ids are encrypted and authenticated (`public-api/ids.ts`); a response that contains an
  internal id is refused; a public key is refused on every internal route (`plugins/public-api-auth.ts`).
- **Tests:** `public-api/tenant-isolation.test.ts`, `public-api/ids.test.ts`, `public-api/plugin.test.ts`,
  `plugins/public-api-auth.test.ts` (every route in the route table).
- **Remaining risk:** search covers the shared index by design, so it tells a customer whether a person is in it.

## P-8 Shared origin (PRD section 9.3)

The API, website, docs and app share `www.skoutai.io`.

| Threat | Control | Test |
|---|---|---|
| A public call reaches the website's own routes | `website/src/middleware.ts` sends `/api/public/*` to the API | `website/src/__tests__/middleware.test.ts` |
| A forged client address defeats IP blocks and allowlists | Caddy accepts the path only with the edge secret (`deploy/hetzner/swarm/Caddyfile`) | `deploy/hetzner/scripts/caddyfile.test.mjs` |
| Cookies reach the API or come back | Removed at the website and at Caddy; the API ignores them | `deploy/hetzner/scripts/caddyfile.test.mjs`, `routes/public-api.routes.test.ts` |
| Another site calls the API from a browser | No CORS headers; no cookie credential, so no CSRF | `routes/public-api.routes.test.ts` |
| A script on the site steals a key typed into "Try it" | Docs CSP; test keys only; keys are never stored | `website/src/__tests__/lib/docs-security.test.ts`, `website/src/__tests__/lib/api-docs-try-it.test.ts` |
| Blocking an attacker takes the website down | The block and the limits match `/api/public/*` only | `plugins/public-api-auth.test.ts` |

- **Remaining risk:** the docs CSP allows inline scripts (`'unsafe-inline'`), so it does not stop an injected inline
  script. **Gap:** nothing tests the deployed edge itself; the tests above read configuration.
