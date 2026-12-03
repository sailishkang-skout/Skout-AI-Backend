/**
 * Pipedrive's REST API (v1), with a workspace's own API token (WB2-023, WB2-064). The token is sent in the
 * `x-api-token` header, never in an address, so it can't reach a log. Errors carry the status and nothing Pipedrive
 * said, which can quote the values sent.
 */
const BASE = "https://api.pipedrive.com/v1";
/** The most records one list call returns. */
export const PIPEDRIVE_PAGE_MAX = 500;
const TIMEOUT_MS = 20_000;

export class PipedriveApiError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number
  ) {
    super(`Pipedrive answered ${status}`);
    this.name = "PipedriveApiError";
  }
}

export type PipedriveObject = "person" | "organization";

interface Envelope<T> {
  success?: boolean;
  data?: T;
  additional_data?: { pagination?: { more_items_in_collection?: boolean; next_start?: number } };
}

async function call<T>(token: string, path: string, init: RequestInit = {}): Promise<Envelope<T>> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { "x-api-token": token, accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}) },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new PipedriveApiError(503);
  }
  if (response.status === 429) {
    const seconds = Number(response.headers.get("retry-after") ?? response.headers.get("x-ratelimit-reset") ?? 2);
    throw new PipedriveApiError(429, Math.max(1, Number.isFinite(seconds) ? seconds : 2) * 1_000);
  }
  if (!response.ok) throw new PipedriveApiError(response.status);
  const body = (await response.json().catch(() => null)) as Envelope<T> | null;
  if (!body || body.success === false) throw new PipedriveApiError(502);
  return body;
}

/** The company (Pipedrive account) the token belongs to. Record ids mean something only within it. */
export async function pipedriveAccount(token: string): Promise<string> {
  const me = await call<{ company_id?: number | string }>(token, "/users/me");
  if (me.data?.company_id === undefined || me.data.company_id === null) throw new PipedriveApiError(502);
  return String(me.data.company_id);
}

export interface PipedriveField {
  key: string;
  name: string;
  fieldType: string;
  /** Whether it may be written through the API. */
  editable: boolean;
}

export async function pipedriveFields(token: string, object: PipedriveObject): Promise<PipedriveField[]> {
  const fields: PipedriveField[] = [];
  for (let start = 0; ; ) {
    const page = await call<Array<{ key?: string; name?: string; field_type?: string; edit_flag?: boolean; bulk_edit_allowed?: boolean }>>(
      token,
      `/${object === "person" ? "personFields" : "organizationFields"}?start=${start}&limit=${PIPEDRIVE_PAGE_MAX}`
    );
    for (const f of page.data ?? []) {
      if (typeof f.key !== "string" || typeof f.name !== "string") continue;
      fields.push({ key: f.key, name: f.name, fieldType: f.field_type ?? "varchar", editable: Boolean(f.edit_flag || f.bulk_edit_allowed) });
    }
    const next = page.additional_data?.pagination;
    if (!next?.more_items_in_collection || typeof next.next_start !== "number") return fields;
    start = next.next_start;
  }
}

/** Saved filters, which is what Pipedrive has instead of lists. */
export async function pipedriveFilters(token: string, object: PipedriveObject): Promise<Array<{ id: string; name: string }>> {
  const found = await call<Array<{ id?: number; name?: string; active_flag?: boolean }>>(token, `/filters?type=${object === "person" ? "people" : "org"}`);
  return (found.data ?? []).filter((f) => typeof f.id === "number" && f.active_flag !== false).map((f) => ({ id: String(f.id), name: f.name ?? `Filter ${f.id}` }));
}

export interface PipedrivePage {
  records: Array<Record<string, unknown> & { id: number }>;
  next: number | null;
}

/** Records in Pipedrive's own order, from `start`, through one saved filter or none. */
export async function pipedriveRecords(token: string, object: PipedriveObject, start: number, limit: number, filterId?: string): Promise<PipedrivePage> {
  const query = new URLSearchParams({ start: String(start), limit: String(Math.min(limit, PIPEDRIVE_PAGE_MAX)), ...(filterId ? { filter_id: filterId } : {}) });
  const page = await call<Array<Record<string, unknown>>>(token, `/${object === "person" ? "persons" : "organizations"}?${query}`);
  const records = (page.data ?? []).filter((r): r is Record<string, unknown> & { id: number } => typeof r.id === "number");
  const pagination = page.additional_data?.pagination;
  return { records, next: pagination?.more_items_in_collection && typeof pagination.next_start === "number" ? pagination.next_start : null };
}

/** Ids of the records whose `field` (email for people, name for organisations) is exactly `value`. */
export async function findPipedriveIds(token: string, object: PipedriveObject, field: "email" | "name", value: string): Promise<string[]> {
  const query = new URLSearchParams({ term: value, fields: field, exact_match: "true", limit: "2" });
  const found = await call<{ items?: Array<{ item?: { id?: number } }> }>(token, `/${object === "person" ? "persons" : "organizations"}/search?${query}`);
  return (found.data?.items ?? []).map((i) => i.item?.id).filter((id): id is number => typeof id === "number").map(String);
}

/** People's email and phone are lists in Pipedrive; one value becomes the primary entry. */
function body(object: PipedriveObject, values: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    out[key] = object === "person" && (key === "email" || key === "phone") ? [{ value, primary: true, label: "work" }] : value;
  }
  return out;
}

export async function createPipedriveRecord(token: string, object: PipedriveObject, values: Record<string, string>): Promise<string> {
  const made = await call<{ id?: number }>(token, `/${object === "person" ? "persons" : "organizations"}`, { method: "POST", body: JSON.stringify(body(object, values)) });
  if (typeof made.data?.id !== "number") throw new PipedriveApiError(502);
  return String(made.data.id);
}

export async function updatePipedriveRecord(token: string, object: PipedriveObject, id: string, values: Record<string, string>): Promise<void> {
  await call(token, `/${object === "person" ? "persons" : "organizations"}/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body(object, values)) });
}
