/**
 * A stand-in for Pipedrive's REST API v1, enough for workbook imports and pushes (WB2-023, WB2-064): the token header,
 * the account, field lists, saved filters, paged people and organisations, exact search, create and update. Shapes follow
 * Pipedrive's documented answers (`{ success, data, additional_data.pagination }`). It is not Pipedrive.
 */
type Record_ = Record<string, unknown> & { id: number };

export interface FakePipedriveCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: Record<string, unknown>;
  token: string | null;
}

const PERSON_FIELDS = [
  { key: "name", name: "Name", field_type: "varchar", edit_flag: false, bulk_edit_allowed: true },
  { key: "email", name: "Email", field_type: "varchar", edit_flag: false, bulk_edit_allowed: true },
  { key: "phone", name: "Phone", field_type: "phone", edit_flag: false, bulk_edit_allowed: true },
  { key: "org_id", name: "Organization", field_type: "org", edit_flag: false, bulk_edit_allowed: true },
  { key: "add_time", name: "Person created", field_type: "date", edit_flag: false, bulk_edit_allowed: false },
  { key: "abc123_title", name: "Job title", field_type: "varchar", edit_flag: true, bulk_edit_allowed: true },
];
const ORG_FIELDS = [
  { key: "name", name: "Name", field_type: "varchar", edit_flag: false, bulk_edit_allowed: true },
  { key: "address", name: "Address", field_type: "address", edit_flag: false, bulk_edit_allowed: true },
  { key: "def456_domain", name: "Domain", field_type: "varchar", edit_flag: true, bulk_edit_allowed: true },
];

export class FakePipedrive {
  companyId = 7_001;
  tokens = new Set<string>();
  persons: Record_[] = [];
  organizations: Record_[] = [];
  filters: Array<{ id: number; name: string; type: "people" | "org"; ids: number[] }> = [];
  calls: FakePipedriveCall[] = [];
  /** Answer the next n calls with 429. */
  busy = 0;
  /** Answer every create with this status instead. */
  refuseCreate: number | null = null;
  private next = 1;

  reset() {
    this.tokens.clear();
    this.persons = [];
    this.organizations = [];
    this.filters = [];
    this.calls = [];
    this.busy = 0;
    this.refuseCreate = null;
    this.companyId = 7_001;
    this.next = 1;
  }

  addPeople(count: number, make: (i: number) => Record<string, unknown>) {
    for (let i = 0; i < count; i++) this.persons.push({ id: this.next++, ...make(i) });
  }

  addFilter(name: string, type: "people" | "org", ids: number[]) {
    const id = 900 + this.filters.length;
    this.filters.push({ id, name, type, ids });
    return id;
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String((input as Request)?.url ?? input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const token = headers.get("x-api-token");
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const path = url.pathname.replace(/^\/v1/, "");
    this.calls.push({ method, path, query: Object.fromEntries(url.searchParams), body, token });
    const answer = (status: number, json: unknown, extra: Record<string, string> = {}) => new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json", ...extra } });
    // The token may only ever arrive in the header.
    if (url.searchParams.has("api_token")) return answer(400, { success: false });
    if (!token || !this.tokens.has(token)) return answer(401, { success: false, error: "unauthorized access" });
    if (this.busy > 0) {
      this.busy -= 1;
      return answer(429, { success: false }, { "retry-after": "1" });
    }
    const page = (items: unknown[]) => {
      const start = Number(url.searchParams.get("start") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const slice = items.slice(start, start + limit);
      const more = start + limit < items.length;
      return answer(200, { success: true, data: slice.length ? slice : null, additional_data: { pagination: { start, limit, more_items_in_collection: more, ...(more ? { next_start: start + limit } : {}) } } });
    };
    const store = (kind: string) => (kind === "persons" ? this.persons : this.organizations);

    if (method === "GET" && path === "/users/me") return answer(200, { success: true, data: { id: 1, company_id: this.companyId } });
    if (method === "GET" && path === "/personFields") return page(PERSON_FIELDS);
    if (method === "GET" && path === "/organizationFields") return page(ORG_FIELDS);
    if (method === "GET" && path === "/filters") {
      const type = url.searchParams.get("type");
      return answer(200, { success: true, data: this.filters.filter((f) => f.type === type).map((f) => ({ id: f.id, name: f.name, active_flag: true })) });
    }
    const list = /^\/(persons|organizations)$/.exec(path);
    if (method === "GET" && list) {
      const filterId = url.searchParams.get("filter_id");
      let items = store(list[1]!);
      if (filterId) {
        const filter = this.filters.find((f) => String(f.id) === filterId);
        if (!filter) return answer(404, { success: false });
        items = items.filter((r) => filter.ids.includes(r.id));
      }
      return page(items);
    }
    const search = /^\/(persons|organizations)\/search$/.exec(path);
    if (method === "GET" && search) {
      const term = (url.searchParams.get("term") ?? "").toLowerCase();
      const field = url.searchParams.get("fields");
      const found = store(search[1]!).filter((r) => {
        const value = r[field ?? "name"];
        const values = Array.isArray(value) ? value.map((v) => String((v as { value: unknown }).value)) : [String(value ?? "")];
        return values.some((v) => v.toLowerCase() === term);
      });
      return answer(200, { success: true, data: { items: found.map((r) => ({ result_score: 1, item: { id: r.id } })) } });
    }
    if (method === "POST" && list) {
      if (this.refuseCreate) return answer(this.refuseCreate, { success: false });
      if (!body?.name) return answer(400, { success: false, error: "Name must be given." });
      const made = { id: this.next++, ...body };
      store(list[1]!).push(made);
      return answer(201, { success: true, data: { id: made.id } });
    }
    const one = /^\/(persons|organizations)\/(\d+)$/.exec(path);
    if (method === "PUT" && one) {
      const record = store(one[1]!).find((r) => r.id === Number(one[2]));
      if (!record) return answer(404, { success: false });
      Object.assign(record, body);
      return answer(200, { success: true, data: { id: record.id } });
    }
    return answer(404, { success: false });
  };
}
