# Runbooks: public API (PAPI-113)

1. [Revoke all keys for a workspace](#1-revoke-all-keys-for-a-workspace)
2. [Block an IP range](#2-block-an-ip-range-on-apipublic)
3. [Rotate the pepper](#3-rotate-the-pepper-last-resort)
4. [Handle a billing dispute](#4-handle-a-billing-dispute)
5. [Change a price safely](#5-change-a-price-safely)

"Ops access" below means a Skout staff member with Ops access in the Skout workspace **and** the permission named.
The API refuses everyone else, customer admins included (`apps/api/src/routes/cops-public-api-gate.ts`).
Routes are under `/api/v1`. Every step that changes something asks for a reason and writes an audit event.

## 1. Revoke all keys for a workspace

**When:** the workspace is compromised, is abusing the API, or its owner asks.
**Who:** Ops access with `access:manage`.

There is no single "revoke all" button. Stop everything first, then revoke key by key.

1. Stop every key at once: `POST /cops/workspaces/:id/api-addon/disable` with `{ "reason": "..." }`.
   Every key of that workspace is refused within seconds. This is reversible.
2. List the keys: `GET /cops/public-api-keys?workspace_id=<id>&status=all&limit=200`. Follow `next_cursor`.
3. For each key whose status is `active`, `grace` or `suspended`:
   `POST /cops/public-api-keys/<key id>/revoke` with `{ "reason": "..." }`. Owners get an email for each key.
4. When the cause is fixed, allow new keys: `POST /cops/workspaces/:id/api-addon/enable`.

**Check:** step 2 again shows only `revoked` and `expired`. A call with an old key answers 401 or 403.
**Undo:** step 1 can be undone with step 4. Revoking cannot; the customer creates new keys.
**Tell:** the workspace owners (email is automatic), the account's Customer Success owner, and security if it was a leak.

## 2. Block an IP range on /api/public/*

**When:** abuse from addresses you can name. A single IP that fails authentication 20 times in a minute is already
blocked for 15 minutes, so check `GET /cops/api-abuse?window=24h` first.
**Who:** whoever manages the website's Vercel project. CustomerOps has no screen for this.

1. Prefer stopping the key: `POST /cops/public-api-keys/<key id>/suspend` with a reason. It is reversible.
2. To block addresses, add a rule in the Vercel project's firewall: path starts with `/api/public/` **and** the IP is
   in the range; action: deny. Always include the path condition, or the website and app are blocked too.

Don't block at Caddy by peer address: Caddy sees Vercel's addresses, and refuses calls that skip the website.

**Check:** a call to `/api/public/v1/health` from that range is refused, and `https://www.skoutai.io` still loads from it.
**Undo:** delete the rule.
**Tell:** engineering; the customer, if the range is theirs.

## 3. Rotate the pepper (last resort)

**When:** `API_KEY_PEPPER` itself is known to have leaked. A leaked key is **not** a reason: revoke the key.
**Who:** engineering, with Product's agreement. It breaks every customer's integration.

What it breaks:

- Every API key of every customer stops working at once (401). Keys can't be converted; each must be recreated.
- If `PUBLIC_API_ID_SECRET` is not set, every public id (`per_`, `com_`, `job_`, `whk_`) changes too, so ids customers
  saved stop working.
- A leak report for an old key can no longer be matched.
- The stored copies used for signatures are encrypted with API_KEY_ENCRYPTION_KEY, not the pepper, so they stay
  readable, but the keys they belong to are recreated anyway.

Steps:

1. Check that `PUBLIC_API_ID_SECRET` is set. If it isn't, ids can't be kept: they are derived from the old pepper, and
   no tool converts them. Say so in the notice.
2. Agree a time, then email the owners of every workspace with an active key. There is no bulk tool for this; take the
   list from `GET /cops/public-api-keys?status=active`.
3. Generate a new value: `openssl rand -base64 32`. Put it in the API's secret store as `API_KEY_PEPPER`. Never commit it.
4. Deploy or restart every API instance and worker together. Mixed values make keys work only some of the time.
5. Revoke the old keys (runbook 1, step 3) so the lists are right. Customers create new ones in Settings, Developers.

**Check:** an old key answers 401; a newly created key works; the API starts (it refuses to start with
`PUBLIC_API_ENABLED=true` and a missing pepper).
**Undo:** put the old value back and redeploy. Old keys work again, unless revoked; keys created since then stop.
**Tell:** all API customers, Customer Success, support, security.

## 4. Handle a billing dispute

**When:** a customer says they were charged wrongly.
**Who:** support investigates; Ops access with `credits:adjust` corrects.

1. Ask for the request ids (`X-Request-Id`, starting `req_`) and the dates. Logs are kept 90 days.
2. Look at the requests and the charges (read-only). The customer sees `req_` and 32 hex characters; the
   database stores the same id as a UUID with dashes, so the queries convert it:

   ```sql
   select created_at, method, endpoint, status_code, error_code, credits_charged, price_applied, api_key_id
   from api_request_log where workspace_id = '<workspace>'
     and request_id = regexp_replace(substr('<req_...>', 5), '^(.{8})(.{4})(.{4})(.{4})(.{12})$', '\1-\2-\3-\4-\5');

   select created_at, kind, action, amount, reference_id, api_key_id
   from credit_transactions where workspace_id = '<workspace>'
     and reference_id = regexp_replace(substr('<req_...>', 5), '^(.{8})(.{4})(.{4})(.{4})(.{12})$', '\1-\2-\3-\4-\5');
   ```

3. Compare with the rules: failed calls, 4xx, 5xx, no result, idempotent replays and the same datum within 30 days cost 0.
   `price_applied` is the price at that moment, so a later price change is not an error.
4. If the charge was wrong: `POST /cops/workspaces/:id/credits` with `{ "amount": <credits>, "reason": "..." }` and a
   new `Idempotency-Key` header. A positive amount gives credits back. Put the request ids in the reason.
5. Never edit `credit_transactions` or `credit_balances`. The ledger is append-only.
6. If many requests are affected, treat it as a bug and tell engineering before correcting customers one by one.

**Check:** the new ledger row and balance are in the workspace's details; the next reconciliation (03:15 UTC) has no mismatch.
**Undo:** post the opposite amount with a reason.
**Tell:** the customer, with the request ids and the correction; finance if money is refunded.

## 5. Change a price safely

**When:** Product approved a new price.
**Who:** Ops access with `access:manage`.

1. Read the current prices: `GET /cops/api-prices` (global) or `GET /cops/workspaces/:id/api-prices` (one customer).
   Write the old values down.
2. Try it on one workspace first, for example Skout's own:
   `PUT /cops/workspaces/:id/api-prices/<operation>` with `{ "credits": 2, "reason": "..." }`.
3. Wait 60 seconds, make one call, and check `X-Credits-Charged` and `price_applied` in the request log.
4. Global: `PUT /cops/api-prices` with `{ "prices": { "<operation>": 2 }, "reason": "..." }`. Send only what changes.
   Requests already running finish at the old price.
5. Remove the trial override: `credits: null` on the step 2 route.

Workspaces with their own override keep it. Prices that only Workbooks use can't be changed on these routes.

**Check:** `GET /cops/api-prices` shows the new price and a history line with your name, the old value and the new value.
**Undo:** repeat step 4 with the old value, or `null` for the built-in default.
**Tell:** Product, Customer Success, and customers before a price rises. Update the pricing page in the docs.

## 6. Keys without an IP allowlist, or made before signing (security review F-6)

Since F-6 every key needs an IP allowlist, and live keys sign each request instead of sending the key. Keys made
before that:

- With no allowlist: refused with `ip_not_allowed` until an owner adds one (Settings → Developers, or `PATCH` on the key).
  They can't be rotated until then.
- Live keys with no stored copy (`can_sign: false`): refused with `authentication_failed`. Rotating gives a key that signs.
- Test keys keep working as Bearer once they have an allowlist.

To list them (read-only):

```sql
select k.workspace_id, k.type, 'sk_' || k.type || '_' || k.prefix as key_id, k.name,
       jsonb_array_length(k.ip_allowlist) = 0 as no_allowlist, k.signing_key_enc is null as cannot_sign
from api_keys k
where k.revoked_at is null and k.expires_at > now()
  and (jsonb_array_length(k.ip_allowlist) = 0 or (k.type = 'live' and k.signing_key_enc is null));
```

On staging, revoke them (runbook 1, step 3) or add an allowlist. Before any customer has a key, nothing else is needed.

## 7. Rotate API_KEY_ENCRYPTION_KEY

**When:** on a schedule, or when the key may have leaked. A leak alone exposes nothing without a database dump, but
rotate anyway. **Who:** engineering. Customers notice nothing.

API_KEY_ENCRYPTION_KEY encrypts the stored copy of each key, which the API needs to check signed requests. It is
32 random bytes, separate from API_KEY_PEPPER (the API refuses to start if they match). Each copy starts with its key
version (`k1:`, `k2:`, ...), so old and new copies can be told apart.

1. Generate the new key: `openssl rand -base64 32`. Never commit it or paste it into a log.
2. In the secret store, set:
   - `API_KEY_ENCRYPTION_KEY_PREVIOUS` = `<current version>:<current key>` (version 1 if
     `API_KEY_ENCRYPTION_KEY_VERSION` was never set)
   - `API_KEY_ENCRYPTION_KEY` = the new key
   - `API_KEY_ENCRYPTION_KEY_VERSION` = the current version + 1

   On staging, `API_KEY_ENCRYPTION_KEY` is the GitHub secret of that name on hetzner-staging; the other two go
   in `ENV_API`.
3. Deploy every API instance. New keys use the new version; old copies still open with the previous key.
4. In an API container: `node dist/scripts/reencrypt-api-key-copies.js` (dry run, prints counts), then the same with
   `--apply`. It prints key ids only, never a key.
5. Run the dry run again: 0 copies on another version.
6. Remove `API_KEY_ENCRYPTION_KEY_PREVIOUS` and deploy. The old key is retired.

**Check:** a signed request with an existing live key works after step 6.
**Undo:** before step 6, put the old key back as `API_KEY_ENCRYPTION_KEY` with its version, and the new one as
previous; run step 4 again. After step 6 the old key is gone, so copies made with it can't be opened.
**If a copy can't be opened** (step 4 lists it): that key can't sign. Its owner rotates it.

## Before a release

- The API docs use the released spec. CI compares the website's `src/content/api/openapi-v1.json` with `openapi/v1.json`: a warning on PRs and develop, a failure on main. If they differ, run `pnpm openapi:sync` in the website, merge that PR, and deploy the website with the API.

## What was tried

| Runbook | Tried on a local test database |
|---|---|
| 1 | Disable, enable, list and revoke routes: `cops-api-settings.routes.test.ts`, `cops-public-api-keys.routes.test.ts` |
| 2 | Suspend: `cops-public-api-keys.routes.test.ts`. The Vercel rule was not tried |
| 3 | Steps 1, 4 and the undo: `apps/api/src/public-api/runbooks.test.ts`. Emailing owners was not tried |
| 4 | Every step, with the SQL above run as written: `apps/api/src/public-api/runbooks.test.ts` |
| 5 | `cops-api-prices.routes.test.ts`, `api-pricing.service.test.ts` |
