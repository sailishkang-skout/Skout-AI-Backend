# GitHub secret scanning partner application (PAPI-110)

**Not sent.** Send it to `secret-scanning@github.com` once the endpoint is live. GitHub asks for agreement to its terms
of participation first, so someone who can sign for the company must send it.

## Application text

> Skout AI (skoutai.io) would like to join the secret scanning partner program for its API keys.
>
> - Secret type name: `skout_api_key`
> - Live keys: `sk_live_[0-9a-f]{12}_[A-Za-z0-9_-]{43}`
> - Test keys (optional): `sk_test_[0-9a-f]{12}_[A-Za-z0-9_-]{43}`
> - Endpoint: `https://<API host>/api/v1/integrations/github/secret-scanning`
> - Test account: `<to be created>`
> - Contact: `<name and address to be filled in>`
>
> The secret part is 32 random bytes. The keys have no checksum.

Fill in before sending: the public API host, a test account (GitHub asks for one), and the contact.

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
