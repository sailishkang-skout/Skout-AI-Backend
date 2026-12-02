# Public API security review (PAPI-115)

**Not signed off.** Prepared 2026-12-01 from the code and its tests. A person must check and sign it. The OWASP ZAP scan has
**not been run**: it needs UAT, or another environment approved for scanning. Beta is blocked until both are done.

"Pass" means code and a test exist for it. "Not checked" needs a deployed environment or a decision.
Test paths are under `apps/api/src/` unless noted. Threats: [threat-model.md](threat-model.md).

## 9.1 Authentication and key handling

| Requirement | Result | Evidence |
|---|---|---|
| Key only in the `Authorization` header | Pass | `plugins/public-api-auth.test.ts` |
| TLS 1.2+; plain HTTP is an error, not a redirect | **Not checked** | Edge behaviour. Test the deployed host: `curl -i http://www.skoutai.io/api/public/v1/health` must not redirect |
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
| Strict CSP on `/docs/*` | **Partly** | Website `docs-security.test.ts`. The CSP allows `'unsafe-inline'` scripts; see finding F-2 |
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
| DSAR deletion removes the person from the API cache | Pass after fix F-1 | `services/api-datum-cache.service.test.ts` |
| Provenance kept, provider name internal | Pass | `public-api/endpoints/contacts.test.ts`, `public-api/plugin.test.ts` |
| Logs: metadata only, 90 days | Pass | `public-api/request-log.test.ts`, `packages/db/src/public-api-maintenance.test.ts` |

## 9.7 Audit, detection and response

| Requirement | Result | Evidence |
|---|---|---|
| One log row per request | Pass | `public-api/request-log.test.ts` |
| Audit for key and price changes | Pass | `routes/developer-api-keys.routes.test.ts`, `routes/cops-api-prices.routes.test.ts` |
| Leaked-key auto-revoke | Pass in code; **GitHub not registered** | `routes/github-secret-scanning.routes.test.ts`, [github-secret-scanning.md](github-secret-scanning.md) |
| Runbooks | Pass | `docs/runbooks/public-api.md` |
| ZAP scan of `/api/public/v1` and `/docs/api` | **Not done** | Needs an approved environment |
| External penetration test (before GA) | **Not done** | PAPI-116 |

## Findings

| # | Severity (proposed) | Finding | State |
|---|---|---|---|
| F-1 | High | Completing an erasure request, or deleting a person, left their data in the API cache (up to 30 days) and saved idempotent responses (24 hours): the removal function existed but nothing called it | Fixed, tested. It clears the requesting workspace only; see open question |
| F-2 | Medium | The docs CSP allows inline scripts, so it doesn't stop an injected inline script from reading a test key | Open |
| F-3 | Medium | Reconciliation alerts logged `[object Object]`, so the workspace and problem were lost | Fixed, tested |
| F-4 | Low | Batch job results that contain an erased person's email stay until they expire (7 days) | Open |
| F-5 | Medium | Outside the public API: about 58 `log.error("...", { ... })` calls pass fields where the logger expects an error, and lose them the same way as F-3. One is the CustomerOps "metric critical" line its alert matches on | Open, reported |

Open question: should a completed erasure clear the person from **every** workspace's API cache? The PRD can be read that way.
Today it clears only the workspace that received the request, like the rest of the erasure flow, so one customer can't
delete another's records.

## Sign-off

| Role | Name | Date | Result |
|---|---|---|---|
| Security reviewer | | | |
| Engineering | | | |
