/**
 * Where a workbook row came from: the `type` of `workbook_rows.source` (WB2-028). The server sets it on every row it
 * creates; a client never does. The row's `created_at` column is when it was added.
 */
export const WORKBOOK_ROW_SOURCE_TYPES = [
  "csv",
  "list",
  "smart_list",
  "search",
  "manual",
  "paste",
  "hubspot",
  "salesforce",
  "pipedrive",
  "apollo",
  "google_sheets",
  "webhook",
  // Copied from an archived workbook (WB2-101).
  "archive",
] as const;

/** Rows with no source, or one not listed above (only possible for rows written before WB2-028). */
export const UNKNOWN_ROW_SOURCE = "unknown";

/** What the rows can be filtered by. */
export const WORKBOOK_ROW_SOURCE_FILTERS = [...WORKBOOK_ROW_SOURCE_TYPES, UNKNOWN_ROW_SOURCE] as const;
export type WorkbookRowSourceFilter = (typeof WORKBOOK_ROW_SOURCE_FILTERS)[number];
