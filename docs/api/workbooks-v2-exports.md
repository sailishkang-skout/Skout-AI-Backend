# Workbooks V2: CSV export

WB2-090, WB2-091. Under `/api/v1/workbooks-v2`. Every route needs `enrichment:capture` (viewers can't export), and an export can be read only by the person who asked for it.

| Method and path | Body | Success | Errors besides 401/403/404/422 validation |
|---|---|---|---|
| `POST /:id/exports` | `{ scope, columnIds, filters?, search?, sort?, rowIds? }` | `201 { data: Export }` | `422 UNKNOWN_COLUMN`; `503 EXPORTS_UNAVAILABLE`; 10 a minute |
| `GET /:id/exports` | | `200 { data }` (own, latest 10) | |
| `GET /:id/exports/:exportId` | | `200 { data: Export }` | |
| `GET /:id/exports/:exportId/download` | | `200` CSV | `409 EXPORT_NOT_READY`; `410 EXPORT_EXPIRED` |

```
Export = { id, status, delivery, rows, rowsDone, error, emailed, createdAt }
status = queued | processing | ready | failed | expired
```

- `scope`: `all`; `filtered` (with `filters` and/or `search`, and only then); `selected` (with up to 10,000 `rowIds`, and only then). `filters` and `sort` have the shapes of `POST /:id/rows/query`.
- `columnIds` (1 to 200) are written in the order given. If any row of the workbook is suppressed, a `Suppressed` column is added so those people can be told apart.
- Values are written as the grid shows them (checkboxes as Yes or No, multi-value cells as `name: value; …`). Where a value came from is never read.
- **Formula injection** (SEC-9): every value and heading starting with `=`, `+`, `-`, `@`, tab or carriage return is prefixed with `'`, and every field is quoted. This includes negative numbers and phone numbers starting with `+`.
- **Up to 10,000 rows** (`delivery: "download"`): ready at once; the file is written as it is downloaded, from the rows as they are then.
- **More than 10,000** (`delivery: "email"`): queued on `skout-workbook-export`, written to storage (`EXPORTS_BUCKET`; a local folder outside production) and the requester is emailed a link to `/app/enrichment/workbooks-v2/<id>?export=<exportId>`. The link carries no access: they sign in and download through the API. `emailed: false` means the mail could not be sent; the file can still be downloaded.
- Membership, permission and the feature switch are checked again when a background export is written. A job tries 3 times. One untouched for 30 minutes is reported failed.
- Downloads end after 7 days. Stored files are removed by the bucket's own 30-day expiry; they are **not** removed earlier, including when a person in them is erased (DSAR).
- The workbook's activity log records each export as started, then completed or failed (EXP-4).
- Exports cost no credits.
