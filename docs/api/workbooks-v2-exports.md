# Workbooks V2: CSV export

WB2-090, WB2-091. Under `/api/v1/workbooks-v2`. Every route needs `enrichment:capture` (viewers can't export), and an export can be read only by the person who asked for it.

| Method and path | Body | Success | Errors besides 401/403/404/422 validation |
|---|---|---|---|
| `POST /:id/exports` | `{ scope, columnIds, filters?, search?, sort?, rowIds? }` | `201 { data: Export }` | `422 UNKNOWN_COLUMN`; `503 EXPORTS_UNAVAILABLE`; 10 a minute |
| `GET /:id/exports` | | `200 { data }` (own, latest 10) | |
| `GET /:id/exports/:exportId` | | `200 { data: Export }` | |
| `GET /:id/exports/:exportId/download` | | `200` CSV | `409 EXPORT_NOT_READY` or `EXPORT_OUTGROWN`; `410 EXPORT_EXPIRED` |
| `POST /:id/exports/:exportId/cancel` | | `200 { data: Export }` (again is fine) | `409 EXPORT_FINISHED` |

```
Export = { id, status, delivery, rows, rowsDone, error, emailed, createdAt }
status = queued | processing | ready | failed | cancelled | expired
```

- `scope`: `all`; `filtered` (with `filters` and/or `search`, and only then); `selected` (with up to 10,000 `rowIds`, and only then). `filters` and `sort` have the shapes of `POST /:id/rows/query`.
- `columnIds` (1 to 200) are written in the order given. If any row of the workbook is suppressed, a `Suppressed` column is added so those people can be told apart.
- Selected `rowIds` that are not in the workbook (another workbook's, or deleted) are refused: `422 UNKNOWN_ROW` with `details.missing`.
- Values are written as the grid shows them (checkboxes as Yes or No, multi-value cells as `name: value; …`). Where a value came from is never read.
- **Formula injection** (SEC-9): every value and heading whose first visible character is `=`, `+`, `-` or `@` (including full-width forms, and after any spaces, control characters, characters Unicode says to ignore, or the blank braille pattern), or which starts with a tab, return or line feed, is prefixed with `'`. Every field is quoted. This includes negative numbers and phone numbers starting with `+`.
- **Order and consistency**: the matching row ids and their order are read once, at the start; cells are then read 1,000 rows at a time. Rows added later are not included, deleted ones are left out, and a cell edited during the export may show its newer value. The ids (not the rows) of one workbook are held in memory.
- **Up to 10,000 rows** (`delivery: "download"`): ready at once; the file is written as it is downloaded, from the rows as they are then. If more than 10,000 match by then: `409 EXPORT_OUTGROWN`.
- **More than 10,000** (`delivery: "email"`): queued on `skout-workbook-export`, written to storage (`EXPORTS_BUCKET`; a local folder outside production) and the requester is emailed a link to `/app/enrichment/workbooks-v2/<id>?export=<exportId>`. The link carries no access: they sign in and download through the API. `emailed: false` means the mail was not sent; the file can still be downloaded. `emailed: null` on a ready export means it is about to be sent.
- Asking again for an identical large export while it is being prepared returns the one in progress.
- The requester gets an in-app notification (`workbook.export.finished`, `entityId` = `<workbookId>:<exportId>`) when a large export is ready or fails.
- Membership, permission and the feature switch are checked again when a background export is written and before its email. A job tries 3 times. One untouched for 30 minutes is reported failed.
- Cancelling stops the job at its next 1,000 rows and removes anything stored.
- Downloads end after 7 days. A sweep (every 10 minutes, in the export worker) then removes the file with every version and delete marker of it, so nothing is left in a versioned bucket. It also removes what failed or cancelled exports left, 30 minutes after they stopped. Deleting versions needs permission to list and delete object versions.
- **Erasure** (SEC-8): a DSAR erasure, or deleting a captured person, removes every stored export of a workbook that holds them (a file need not have a column that says who a line is about), and any other stored export that names them. Those exports become `failed`, saying to export again, **before** any file is deleted, so downloads stop even if storage fails; the erasure is then not reported complete, and the sweep or a repeat deletes the files. Every version and delete marker of each file is deleted. Exports still being written are stopped, and finished files are checked again once the erasure is saved.
- **What erasure cannot reach**: a file already downloaded or being downloaded at that moment; an exported copy of a person who had been removed from the workbook before the erasure, if the file has no column that identifies them (it goes within 7 days); storage-level retention such as Cloud Storage soft delete (a deleted file stays restorable by a storage administrator for its retention time), backups or replication.
- The workbook's activity log records each export as started, then completed, failed or cancelled, with the person, time, scope, column ids and row count (EXP-4); a download that broke off and was then repeated records both. Cell values are never recorded.
- Exports cost no credits.
