# Public API security review (PAPI-115)

**Not signed off.** Prepared 2026-12-01 from the code and its tests, updated 2026-12-03. The feature owner and Aditya sign it.
The OWASP ZAP scan has **not been run** yet. Aditya approved it on a Vercel Preview deployment (pointed at staging), with
a test workspace and short-lived test and live keys that are revoked afterwards. Beta is blocked until the scan is done and
this is signed. Aditya ran an internal pen test on 2026-12-03 (no critical finding); its findings are PT-1 to PT-6 below.

"Pass" means code and a test exist for it. "Not checked" needs a deployed environment or a decision.
Test paths are under `apps/api/src/` unless noted. Threats: [threat-model.md](threat-model.md).

## 9.1 Authentication and key handling

| Requirement | Result | Evidence |
|---|---|---|
| Key only in the `Authorization` header | Pass | `plugins/public-api-auth.test.ts` |
| Live keys never sent: each request signed (HMAC over method, path and query, timestamp, nonce, body hash), 5-minute window, nonce used once | Pass | `plugins/public-api-auth.test.ts` ("signed requests for live keys"), `public-api/signing.ts` |
| Every key has an IP allowlist, no wider than /8 (IPv4) or /32 (IPv6) | Pass | `services/public-api-keys.service.test.ts`, `routes/developer-api-keys.routes.test.ts` |
| TLS 1.2+; plain HTTP is an error, not a redirect | **Fail, mitigated**, see F-6 | Checked 2026-12-03: `http://www.skoutai.io/api/public/v1/health` and `http://skoutai.io/...` answer `308` (Vercel), `http://stg.skoutai.io/...` answers `308` (Caddy). Signing and allowlists make a captured request useless |
| Peppered HMAC, constant-time compare, never logged | Pass | `services/public-api-keys.service.test.ts`, `plugins/log-redaction.test.ts` |
| A public key is refused on every internal route | Pass | `plugins/public-api-auth.test.ts` (full route table) |
| Cookies and app JWTs are not accepted | Pass | `plugins/public-api-auth.test.ts`, `routes/public-api.routes.test.ts` |
| Unknown prefix and wrong secret: same 401 | Pass | `services/public-api-keys.service.test.ts` |
| Unknown prefix and wrong secret: same timing | **Not checked** | Code compares a dummy digest; no test measures time |
| Keys expire within 90 days | Pass | `services/public-api-keys.service.test.ts`, `packages/db/src/public-api-keys.test.ts` |

## 9.2 Authorization and tenant isolation

| Requirement | Result | Evidence |
|---|---|---|
| Workspace only from the key; `workspace_id` refused | Pass | `public-api/plugin.test.ts`, `public-api/tenant-isolation.test.ts` |
| A's key can't read, match or bill B | Pass | `public-api/tenant-isolation.test.ts`; filters removed one by one to prove it fails |
| Scopes from a static map | Pass | `public-api/scopes.test.ts` |

## 9.3 Shared origin

| Requirement | Result | Evidence |
|---|---|---|
| `/api/public/*` goes to the API only | Pass in config, **not checked** when deployed | Website `middleware.test.ts`, `deploy/hetzner/scripts/caddyfile.test.mjs` |
| Cookies stripped | Pass | same, and `routes/public-api.routes.test.ts` |
| No CORS headers | Pass | `routes/public-api.routes.test.ts` |
| No CSRF exposure | Pass | Header-only credential |
| Strict CSP on `/docs/*` | **Partly**, accepted for beta | Website `docs-security.test.ts`. The CSP allows `'unsafe-inline'` scripts; see F-2 |
| "Try it" test keys only, key never stored or sent to analytics | Pass | Website `api-docs-try-it.test.ts` |
| Blocks and limits match the path only | Pass | `plugins/public-api-auth.test.ts` |

## 9.4 Abuse and cost

| Requirement | Result | Evidence |
|---|---|---|
| Rate limits, failed-auth limits, quotas | Pass | `lib/public-rate-limit.test.ts`, `plugins/public-api-auth.test.ts`, `services/api-limits.service.test.ts` |
| Credit caps per key and workspace | Pass | `services/api-limits.service.test.ts` |
| No live access for trials by default | Pass | `services/public-api-keys.service.test.ts` |
| IP allowlist per key | Pass | `plugins/public-api-auth.test.ts` |
| Spike alert at 5 times the average | Pass | `routes/cops-api-abuse.routes.test.ts` |
| Terms accepted before the add-on is enabled | Pass | `routes/developer-api-addon.routes.test.ts`, `routes/cops-api-settings.routes.test.ts` |

## 9.5 Input, output and transport

| Requirement | Result | Evidence |
|---|---|---|
| Strict schemas, 1 MB limit, 30 s limit | Pass | `public-api/plugin.test.ts` |
| No internal ids, provider names, stacks or SQL errors | Pass | `public-api/plugin.test.ts`, `public-api/ids.test.ts` |
| HSTS, `nosniff`, `no-store` on every response | Pass | `public-api/plugin.test.ts` |
| Webhook SSRF protection | Pass | `services/webhook-url-guard.test.ts` |

## 9.6 Privacy

| Requirement | Result | Evidence |
|---|---|---|
| Suppressed people are never returned by find | Pass | `public-api/endpoints/contacts.test.ts` |
| Suppressed people are never returned by search or match | Pass | `public-api/endpoints/people-search.test.ts`, `public-api/endpoints/people.test.ts` |
| DSAR deletion removes the person from the API cache, saved responses and finished batch jobs, in every workspace | Pass after fixes F-1 and F-4 | `services/api-datum-cache.service.test.ts` |
| Provenance kept, provider name internal | Pass | `public-api/endpoints/contacts.test.ts`, `public-api/plugin.test.ts` |
| Logs: metadata only, 90 days | Pass | `public-api/request-log.test.ts`, `packages/db/src/public-api-maintenance.test.ts` |

## 9.7 Audit, detection and response

| Requirement | Result | Evidence |
|---|---|---|
| One log row per request | Pass | `public-api/request-log.test.ts` |
| Audit for key and price changes | Pass | `routes/developer-api-keys.routes.test.ts`, `routes/cops-api-prices.routes.test.ts` |
| Leaked-key auto-revoke | Pass in code; **GitHub not registered** | `routes/github-secret-scanning.routes.test.ts`, [github-secret-scanning.md](github-secret-scanning.md) |
| Runbooks | Pass | `docs/runbooks/public-api.md` |
| ZAP scan of `/api/public/v1` and `/docs/api` | **Not done** | Staging approved; needs a test key there |
| External penetration test (before GA) | **Not done** | PAPI-116 |

## Findings

| # | Severity (proposed) | Finding | State |
|---|---|---|---|
| F-1 | High | Completing an erasure request, or deleting a person, left their data in the API cache (up to 30 days) and saved idempotent responses (24 hours): the removal function existed but nothing called it | Fixed, tested (#340). Since #355 an erasure request clears every workspace, as decided in review; deleting a person clears only that workspace |
| F-2 | Medium | The docs CSP allows inline scripts, so it doesn't stop an injected inline script from reading a test key | Accepted for beta (Aditya, 2026-12-02). After GA: a nonce-based CSP, which needs the docs pages rendered per request: website#31 |
| F-3 | Medium | Reconciliation alerts logged `[object Object]`, so the workspace and problem were lost | Fixed, tested (#340) |
| F-4 | Low | Batch job results that contain an erased person's email stay until they expire (7 days) | Fixed, tested (#355): their items in finished jobs are replaced, in every workspace. A job still running when the request completes keeps them, at most until it finishes and its 7 days pass |
| F-5 | Medium | Outside the public API: about 58 `log.error("...", { ... })` calls pass fields where the logger expects an error, and lose them the same way as F-3. One is the CustomerOps "metric critical" line its alert matches on | Fixed, tested (#348) |
| F-6 | Medium | Plain HTTP to `/api/public/*` is redirected (`308`) to HTTPS instead of refused. A client configured with `http://` keeps working, and sends its key unencrypted on every first request | **Mitigated in the protocol**, as decided by Aditya (2026-12-03), since DNS can't change now. Live keys sign each request and are never sent, so a captured request holds nothing reusable, and a replay is refused (nonce, 5-minute window). Every key needs an IP allowlist. Test keys still go as Bearer, for the docs' "Try it"; they only return sample data. The redirect itself stays |
| PT-1 | — | Internal pen test, 2026-12-03 (Aditya): edge-secret bypass, port exposure, TLS, auth, brute-force limiting, CORS, tenant isolation, credit locking and webhook SSRF | Passed. Authenticated checks (cross-workspace ids, scopes, caps, batch limits, live webhook SSRF) move to the ZAP pass, with keys |
| PT-2 | Medium | A malformed `%` in the query (e.g. `?q=%E0%A4%A`) made `decodeURIComponent` throw in the auth hook: 500 | Fixed, tested: `400 invalid_request` in the public error format |
| PT-3 | Low | `OPTIONS`, and any method without a route, under `/api/public/v1/*` went to the internal 404 handler: route text in the body, another HSTS value, request ids that didn't match | Fixed, tested: a public `404 not_found` or `405 method_not_allowed` (with `Allow`) for every method under the prefix |
| PT-5 | High | SSH (22) on the staging VM was open to the whole internet | Fixed in code: deploys go through an IAP tunnel (`deploy/gcp/terraform/ssh-iap.tf`), and `admin_cidrs` refuses `0.0.0.0/0`. **Takes effect when Aditya applies Terraform** (steps in `docs/ops/ssh-via-iap.md`) |
| PT-6 | Low | The failed-auth block is per IP, so customers behind one shared IP can lock each other out | Fixed, tested: failures of a key that exists (wrong secret or signature, old timestamp, replay, a live key sent as Bearer) are counted and blocked per IP and key. Guesses at unknown keys and malformed credentials still count against the IP, so guessing is still blocked |

## Before sign-off

- [ ] ZAP baseline and API scan on a Preview deployment, with test and live keys, no high or critical result open
- [x] F-6 decided (2026-12-03): mitigated with signed requests and mandatory allowlists
- [ ] F-6, PT-2, PT-3 merged and deployed to staging; staging keys without an allowlist revoked or updated
- [ ] PT-5 applied (Terraform)
- [x] F-2 accepted for beta, with a ticket for the nonce-based CSP (website#31)

## Sign-off

| Role | Name | Date | Result |
|---|---|---|---|
| Feature owner | Sahilpreet | | |
| Co-signer | Aditya | | |
