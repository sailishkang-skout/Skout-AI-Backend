# GitHub secret scanning partner application (PAPI-110)

**Not sent, on hold** until there is a production host (Aditya, 2026-12-03). Send it once the endpoint is live in production. Sailish or Aditya sends it, because it accepts GitHub's
terms of participation for the company (decided in review, 2026-12-02).

Checked on 2026-12-03: the endpoint is live on staging. `POST https://stg.skoutai.io/api/v1/integrations/github/secret-scanning`
with no signature answers `401 invalid_signature`.

## Application text

> Skout AI (skoutai.io) would like to join the secret scanning partner program for its API keys.
>
> - Secret type name: `skout_api_key`
> - Live keys: `sk_live_[0-9a-f]{12}_[A-Za-z0-9_-]{43}`
> - Test keys (optional): `sk_test_[0-9a-f]{12}_[A-Za-z0-9_-]{43}`
> - Endpoint: `https://<production host>/api/v1/integrations/github/secret-scanning`
> - Staging endpoint, for your tests: `https://stg.skoutai.io/api/v1/integrations/github/secret-scanning`
> - Test account: `<GitHub account to be created>`
> - Contact: `<name and shared address>`
>
> The secret part is 32 random bytes. The keys have no checksum.

Fill in before sending:

- **Production host:** the `PUBLIC_HOST` the production stack is deployed with. Only staging is deployed today. The path is
  the same as on staging, and the route goes to the API (Caddy `handle /api/*`), not through the website's proxy.
- **Test account:** a GitHub account owned by Skout, so GitHub can send test reports. A shared address, not a person's.
- **Contact:** who GitHub writes to about the integration.

## How the endpoint behaves

- `POST` only, no Skout login. GitHub's signature (`Github-Public-Key-Identifier`, `Github-Public-Key-Signature`) over the
  raw body is checked against GitHub's published keys before anything else.
- 401 for a missing or wrong signature, 400 for a body that isn't a report, 413 over 256 KB, 429 over 60 calls a minute.
- 503 when GitHub's keys can't be read or the API has no pepper, so a real report is not lost as a success.
- Otherwise 200 `{ "received": true }`, whether or not a key was ours.
- A matching key is revoked, audited and dropped from the caches, and the owners are emailed the masked key.
- GitHub's format has no timestamp, so a replay can't be refused. It changes nothing: the key is already revoked.

The API must be able to reach `https://api.github.com`. GitHub recommends no more than one key read per hour or so; the
endpoint caches the keys for an hour.
