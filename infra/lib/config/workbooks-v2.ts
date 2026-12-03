/**
 * The day Workbooks V2 became generally available, for the API's environment (WB2-102). Nothing is set until a date is
 * given; a date that isn't one stops the synth rather than reaching the retirement gate.
 */
export function workbooksV2GaDate(value: unknown): { WORKBOOKS_V2_GA_DATE?: string } {
  if (value === undefined || value === null || value === "") return {};
  const date = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || !new Date(`${date}T00:00:00Z`).toISOString().startsWith(date)) {
    throw new Error(`workbooksV2GaDate must be a date, YYYY-MM-DD: ${date}`);
  }
  return { WORKBOOKS_V2_GA_DATE: date };
}
