# Live checks against OpenRouter, Apollo, HubSpot and Pipedrive (3 December 2026)

Written for: reviewers of the Apollo fix and owners of the AI, Apollo and CRM features.

The first checks of these paths against the real services, with keys the account owner supplied for testing. Local, non-production stack. Only made-up data or public domain names were sent; reads only, **nothing was written into any of the accounts**. No key or imported value is recorded here, and local copies were deleted afterwards. No deployed environment was used.

| Service | Result |
|---|---|
| OpenRouter (AI columns) | **Works** |
| Apollo | **Was broken: no key could be saved.** Fixed in this change, then works |
| HubSpot import | **Works** for contacts and companies |
| Pipedrive | The key is valid; **Skout has no Pipedrive connection to test** (no call to Pipedrive anywhere in the product) |

## Apollo: two faults, fixed

| Fault | Cause | Effect |
|---|---|---|
| Saving or testing any Apollo key failed with "Apollo couldn't check the key just now" | the check posted the key in the body to `/v1/auth/health`, which Apollo answers 404, for a valid key and a made-up one alike | nobody could connect Apollo, so the workbook import and the sequence import could not be used |
| The old sequence import failed | key in the body: 422 "API key must be passed in the X-Api-Key header"; and fetching one sequence sent a body with `GET`, which Node refuses before the request leaves | sequence list and import did not work |

The key now goes only in the `X-Api-Key` header, to `/api/v1`. The repository's fake Apollo had imitated the old behaviour, which is why tests passed; it now refuses a key in the body as Apollo does. Four new tests, three of which fail on the previous code.

After the fix, on the real account: a made-up key is refused as invalid; the real key saves and tests; the sequence list loads; the workbook's Apollo source offers its fields; importing says "Apollo has no contacts yet".

**Not verified:** importing actual Apollo contacts, list filtering and one sequence's import: the account has no saved contacts, lists or sequences.

## OpenRouter

- `workbook-ai.smoke.test.ts` (never run before for want of a key): both real calls passed.
- Through the product: category, text and yes/no columns on 3 rows each completed with typed values and counted 3 AI actions each, 0 Data Credits.
- Web research needs a premium allowance, which is 0 by default; with an allowance of 10, 3 rows completed with 5 source pages each.
- One answer was wrong: "no" to whether the project at python.org is open source or openly licensed. Such cells are marked model-only. Answers were not otherwise fact-checked.
- No key appeared in the API log. Total spend about US $0.03.

## HubSpot

The key supplied is a **CLI personal access key**, which HubSpot exchanges for a short-lived token with read scopes only. The product normally connects through its own HubSpot app sign-in, so **the sign-in, its scopes and token refresh were not tested**; the token was placed in a local connection.

- Contact fields (297) and company fields (170) were described.
- 2 contacts (7 fields) and 1 company (6 fields) imported, all completed, record ids kept. Columns that came in empty are empty in HubSpot.
- Saved lists could not be checked: the token lacks the lists scope.
- The push-to-CRM field screen loaded. **Pushing was not tested**: the token cannot write, and writing to a real CRM needs approval.

## Still needed

A HubSpot app sign-in against a test portal and an approved write test; Apollo test contacts, a list and a sequence; the owner's decision whether Pipedrive is wanted.
