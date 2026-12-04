# "Delete person" while an import is under way: for privacy and security review

Written for: the privacy and security reviewers. 4 December 2026. **Not approved. Nothing is deployed.**

## Product decision

A person deleted by a user must not be re-added by the same in-progress import. Privacy and security approval is required before deciding what deletion metadata may be kept, and for how long.

## What was built: nothing new is kept

There is no suppression or tombstone record, hash or list. Instead the deletion, in its own transaction, ends every Workbooks V2 import in the workspace that could still add the person.

| Import under way (queued or processing) | What the deletion does |
|---|---|
| CSV file, or a Google Sheets tab already copied, whose rows still to be added name the person | Ends it |
| The same, with no remaining row naming them | Leaves it |
| HubSpot, Pipedrive, Salesforce or Apollo import | Ends it: what it has still to read is not known |
| Google Sheets pull whose tab is not yet copied | Ends it, for the same reason |
| Smart list whose matches are still being read | Ends it: it has no selection to take them out of |
| List, chosen smart list or Search addition (fixed selection) | Leaves it, with the person blanked from the selection |
| Imports of other workspaces | Untouched |

"Names the person" is the matching that erasure already uses: their email address, their LinkedIn profile or their prospect id. A name or phone number alone matches nothing, as for rows already in workbooks.

An ended import shows as failed with `PERSON_DELETED`. Rows it had already added stay, except the person's, which the deletion removes. Its stored file is deleted, and its skipped-rows report is written without the person's values.

## Concurrency

Every chunk of every import takes the workspace's erasure lock, shared, before any row lock; deletion and data subject erasure take it exclusively. So a chunk is wholly before the deletion (which then removes what it wrote) or wholly after it (and sees the import ended, or the person blanked). Tests hold a worker in the middle of a chunk while a deletion arrives, with two workers on one import.

This also closed an existing fault that affected data subject erasure too: an addition from a list or Search read its batch of people before locking, so someone erased in that moment could be added back from the search index.

## Audit

`enrichment.delete` and `workbook.person.erased` record how many imports were ended. No value of the person's is written. Each ended import keeps its status and code.

## Retention and adding again

Nothing is retained for this purpose, so there is nothing to expire. Importing again, or adding the person from a list or Search, after the deletion is a person's own new action and adds what the source then holds. The user is told this in the ended import's message.

## Cost of keeping nothing

- Deleting one person ends **every** CRM and Apollo import under way in the workspace, including company imports and imports that never held them.
- A deletion waits for chunks being written in the workspace (at most 1,000 rows each), and imports wait while it runs.
- A narrower alternative needs something kept about the person (for example a salted one-way hash of their address and profile, workspace scoped, removed after a set period) so that CRM records could be screened line by line instead. **Not built.** It would need your approval of the fields and the period.

## Not covered

- Data subject erasure is unchanged: it records a request, and imports under way screen against it.
- A file uploaded while the deletion is running and confirmed after it has finished is added: that confirmation is a new action.
- Rows posted to a workbook's inbound webhook after the deletion are added: they are new data from outside.
- Only Workbooks V2 imports were changed. Other ways of creating people in Skout (CRM sync, extension capture, imports outside workbooks) were not examined for this.

## Decisions needed

| Question | Decision | Name | Date |
|---|---|---|---|
| Is keeping nothing, and ending the imports above, acceptable? | | | |
| Or should a minimal record be kept to end fewer imports? Which fields, how long? | | | |
| Is adding the person again by a later, deliberate import acceptable? | | | |
