# Google Sheets scope (M4): decision needed

Written for: the product owner and security reviewer. Researched 3 December 2026. **Nothing was changed.**

## Today
`spreadsheets.readonly`: lets Skout read every spreadsheet the connected person can. Chosen in WB2-025 so a person can paste a link. SEC-7 asks for the narrowest scope that works ("selected file, read-only").

## The narrower option
`drive.file` is accepted by both calls the import uses ([spreadsheets.get](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/get), [values.get](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/get)). It covers files the app creates or the person selects through the Google Picker or the app's own picker ([Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)). Google classes it non-sensitive; `spreadsheets.readonly` is sensitive and needs extra verification. Note `drive.file` is not read-only: it also allows changes to the selected files.

**Pasting a link:** the documentation read does not say it grants access under `drive.file`. Assume it does not.

## What changing needs
- Frontend: Google Picker in place of the paste-a-link box ([setup](https://developers.google.com/workspace/drive/picker/guides/web-picker): Picker API, API key, project number as app id).
- Existing connections: reconnect; saved tabs that are pulled again would need their file selected once. This breaks existing integrations if done silently.
- Google review of the changed consent screen.
- A test with a real Google account (not done).

## Options
1. Move to `drive.file` with the Picker (closer to SEC-7; more work; reconnection).
2. Keep `spreadsheets.readonly` and record an accepted risk against SEC-7.

Decision: ____________  Owner: ____________  Date: ________

## Product decision, 4 December 2026

"Use minimum required OAuth scopes, with read-only access for workbook imports." The exact scope is to be confirmed by the security owner before production permission configuration changes. **Not yet confirmed. The requested scope was not changed.**

| Requirement | Where it stands |
|---|---|
| Read-only | Met by `spreadsheets.readonly`, the only scope requested. A test checks the address sent to Google; another that import and pull only ever send `GET` to the Sheets API |
| No write permission | Met: no scope that can write is requested |
| Minimum | The narrowest **read-only** scope that works with a pasted link. `drive.file` is narrower in reach (chosen files only) but is not read-only |
| Tokens | Encrypted at rest, never returned, revocable from Settings (existing; tested) |
| Explanation to the person | Settings and "Add rows" now say that Google's permission covers every spreadsheet they can open, that it is read-only, and that Skout reads only those whose link they paste |
| Permission errors | Each refusal has its own message and next step (existing; tested) |
| Existing connections | Unaffected: nothing about the grant changed |

Needs more than this scope, and therefore not done: picking a file from a list (Drive scopes and the Google Picker); writing anything back to a sheet.

For the security owner to confirm: that `https://www.googleapis.com/auth/spreadsheets.readonly` is the scope for production, as an accepted risk against SEC-7's "selected file".

Confirmed by: ____________  Date: ________
