import { CrmSourceError, type CrmField, type CrmFieldType, type CrmObject, type CrmRecordSource } from "../crm-record-source.js";
import { PipedriveApiError, pipedriveFields, pipedriveFilters, pipedriveRecords, type PipedriveObject } from "../pipedrive.client.js";

const objectOf = (object: CrmObject): PipedriveObject => (object === "company" ? "organization" : "person");

const TYPES: Record<string, CrmFieldType> = { double: "number", int: "number", monetary: "number", date: "date", phone: "phone", enum: "enumeration", set: "enumeration" };

/** What Pipedrive answered, in the terms an import understands. */
async function reading<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof PipedriveApiError)) throw error;
    if (error.status === 401) throw new CrmSourceError("reauth");
    if (error.status === 403 || error.status === 402) throw new CrmSourceError("scope");
    if (error.status === 404) throw new CrmSourceError("not_found");
    if (error.status === 429) throw new CrmSourceError("rate_limited", error.retryAfterMs);
    if (error.status === 400 || error.status === 422) throw new CrmSourceError("rejected");
    throw new CrmSourceError("unavailable");
  }
}

/**
 * A field's value as one piece of text. People's emails and phones are lists, of which the primary entry is read; a
 * linked organisation or owner is read by its name.
 */
export function pipedriveValue(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (Array.isArray(value)) {
    const entries = value.filter((v): v is { value?: unknown; primary?: boolean } => typeof v === "object" && v !== null);
    const chosen = entries.find((v) => v.primary) ?? entries[0];
    return chosen ? pipedriveValue(chosen.value) : null;
  }
  if (typeof value === "object") {
    const named = value as { name?: unknown; value?: unknown };
    return typeof named.name === "string" ? named.name || null : pipedriveValue(named.value);
  }
  return String(value);
}

/**
 * WB2-023 — people and organisations from the workspace's Pipedrive account, read a page at a time for a workbook
 * import: every record, or one saved filter. Pipedrive's filters are built in Pipedrive; none are built here.
 */
export const pipedriveRecordSource: CrmRecordSource = {
  objects: ["contact", "company"],
  views: { label: "filter", note: "Build a filter in Pipedrive to import part of your records." },
  maxFilters: 0,
  maxRateLimitWaitMs: 30_000,
  operatorsFor: () => [],
  defaultFields: (object) => (object === "company" ? ["name", "address"] : ["name", "email", "phone", "org_id"]),
  async listFields(token, object) {
    const fields = await reading(() => pipedriveFields(token, objectOf(object)));
    return fields.map((f): CrmField => ({
      name: f.key,
      label: f.key === "org_id" ? "Organization" : f.name,
      type: TYPES[f.fieldType] ?? "string",
      ...(f.key === "email" ? { holds: "email" as const } : {}),
    }));
  },
  listViews: async (token, object) => (await reading(() => pipedriveFilters(token, objectOf(object)))).map((f) => ({ ...f, count: null })),
  // Pipedrive does not say how many records a list or filter holds without reading them.
  count: async () => null,
  async page(token, query, cursor, limit) {
    const start = cursor === null ? 0 : Number(cursor);
    const found = await reading(() => pipedriveRecords(token, objectOf(query.object), start, limit, query.viewId));
    return {
      records: found.records.map((record) => ({ id: String(record.id), properties: Object.fromEntries(query.fields.map((field) => [field, pipedriveValue(record[field])])) })),
      next: found.next === null ? null : String(found.next),
    };
  },
};
