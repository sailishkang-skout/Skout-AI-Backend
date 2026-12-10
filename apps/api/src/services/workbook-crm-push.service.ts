import { and, eq, lte, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { createLogger } from "@skout/observability";
import { crmAccess, type CrmSession } from "./workbook-crm-access.js";
import { CrmSourceError } from "./crm-record-source.js";
import {
  HubSpotApiError,
  HubSpotRateLimitError,
  createHubSpotRecord,
  fetchHubSpotPushProperties,
  findHubSpotIds,
  updateHubSpotRecord,
  type HubSpotPushProperty,
  type HubSpotPushObject,
} from "./hubspot.client.js";
import { PipedriveApiError, createPipedriveRecord, findPipedriveIds, pipedriveFields, updatePipedriveRecord, type PipedriveObject } from "./pipedrive.client.js";
import { findOptedOut } from "./cops-can-contact.js";
import { auditAction, type Action, type ActionContext, type ActionInputs, type ActionResult } from "./workbook-actions.service.js";
import { normalizedEmail } from "./workbook-person.service.js";
import { WorkbookV2Error } from "./workbook-v2.service.js";

/**
 * Pushing a row to a CRM (WB2-064; Workbooks PRD ACT-3). A row that came from the same CRM account updates the record
 * it came from. Any other row updates the record matching its email (contact) or domain (company), and makes one only
 * when there is none. HubSpot and Pipedrive (the workspace's own API token). Salesforce has no connection yet.
 *
 * Never two records for one key: before creating, the key is claimed in `workbook_crm_pushes`. If a creation's outcome
 * is unknown (the answer was lost), the claim stays, and until the CRM's search has had time to show the record, the
 * row says so instead of creating again.
 */
const { workbookCrmPushes } = schema;
const log = createLogger("workbook-crm-push");

export const CRM_PUSH_PROVIDERS = ["hubspot", "pipedrive"] as const;
/** How long an unanswered creation blocks another for the same key. HubSpot's search lags behind writes by far less. */
export const CLAIM_MS = 15 * 60_000;

const objectType = (object: "contact" | "company"): HubSpotPushObject => (object === "company" ? "companies" : "contacts");
const pipedriveObject = (object: "contact" | "company"): PipedriveObject => (object === "company" ? "organization" : "person");

/** What went wrong in a CRM call, whichever CRM. Null for anything that isn't a CRM's answer. */
interface Failure {
  status: number;
  /** The record a refused creation says already exists. */
  existingId?: string;
  retryAfterMs?: number;
}

/** What pushing needs from one CRM. Everything else (matching, claims, suppression, audit) is shared. */
interface PushClient {
  label: string;
  /** The field an existing record is found by, and that a new one needs. */
  keyField(object: "contact" | "company"): string;
  /** Fields a new record must be given; any one of each group will do. */
  requiredFields(object: "contact" | "company"): string[][];
  fields(token: string, object: "contact" | "company"): Promise<HubSpotPushProperty[]>;
  find(token: string, object: "contact" | "company", field: string, value: string): Promise<string[]>;
  create(token: string, object: "contact" | "company", values: Record<string, string>): Promise<string>;
  update(token: string, object: "contact" | "company", id: string, values: Record<string, string>): Promise<void>;
  failure(error: unknown): Failure | null;
}

const hubspotClient: PushClient = {
  label: "HubSpot",
  keyField: (object) => (object === "company" ? "domain" : "email"),
  requiredFields: (object) => REQUIRED_FIELDS[object].map((group) => [...group]),
  fields: (token, object) => fetchHubSpotPushProperties(token, objectType(object)),
  find: (token, object, field, value) => findHubSpotIds(token, objectType(object), field, value),
  create: (token, object, values) => createHubSpotRecord(token, objectType(object), values),
  update: (token, object, id, values) => updateHubSpotRecord(token, objectType(object), id, values),
  failure(error) {
    if (error instanceof HubSpotRateLimitError) return { status: 429, retryAfterMs: error.retryAfterMs };
    if (error instanceof HubSpotApiError) return { status: error.status, ...(error.existingId ? { existingId: error.existingId } : {}) };
    return null;
  },
};

/** Fields of these kinds hold ids or options in Pipedrive, which a workbook value is not. */
const PIPEDRIVE_UNWRITABLE = new Set(["org", "people", "user", "visible_to", "status", "enum", "set", "daterange", "timerange", "time"]);
/** Built-in fields that the API writes although Pipedrive marks them not editable in bulk. */
const PIPEDRIVE_BUILT_IN = new Set(["name", "first_name", "last_name", "email", "phone", "address"]);

/**
 * Pipedrive: people are found by email and organisations by name, Pipedrive having no domain field of its own. A person
 * also needs a name, which Pipedrive requires.
 */
const pipedriveClient: PushClient = {
  label: "Pipedrive",
  keyField: (object) => (object === "company" ? "name" : "email"),
  requiredFields: (object) => (object === "company" ? [["name"]] : [["email"], ["name"]]),
  async fields(token, object) {
    return (await pipedriveFields(token, pipedriveObject(object))).map((f) => ({
      name: f.key,
      label: f.name,
      type: f.fieldType,
      readOnly: PIPEDRIVE_UNWRITABLE.has(f.fieldType) || !(f.editable || PIPEDRIVE_BUILT_IN.has(f.key)),
    }));
  },
  find: (token, object, field, value) => findPipedriveIds(token, pipedriveObject(object), field === "email" ? "email" : "name", value),
  create: (token, object, values) => createPipedriveRecord(token, pipedriveObject(object), values),
  update: (token, object, id, values) => updatePipedriveRecord(token, pipedriveObject(object), id, values),
  failure: (error) => (error instanceof PipedriveApiError ? { status: error.status, ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}) } : null),
};

const CLIENTS: Record<(typeof CRM_PUSH_PROVIDERS)[number], PushClient> = { hubspot: hubspotClient, pipedrive: pipedriveClient };
const clientOf = (provider: string): PushClient => {
  assertProvider(provider);
  return CLIENTS[provider as (typeof CRM_PUSH_PROVIDERS)[number]];
};

export interface CrmPushSettings {
  provider: string;
  object: "contact" | "company";
  mapping: Array<{ crmField: string }>;
}

/** The fields a new record must be given, by what the column pushes. Any one of each group will do. */
export const REQUIRED_FIELDS = { contact: [["email"]], company: [["domain"], ["name", "domain"]] } as const;

export interface CrmTarget {
  provider: string;
  object: "contact" | "company";
  requiredFields: string[][];
  fields: Array<{ name: string; label: string; type: string }>;
}

const connectionProblem = (message: string) => new WorkbookV2Error("CRM_CONNECTION_REQUIRED", 422, message);

/** Where a person connects each CRM. */
const WHERE = { hubspot: "Connect HubSpot in Settings", pipedrive: "Add your Pipedrive API token in Settings → Integrations" } as const;

async function openCrm(db: Db, context: Pick<ActionContext, "config" | "workspaceId">, provider: string): Promise<CrmSession> {
  const { label } = clientOf(provider);
  try {
    return await crmAccess(db, context.config).open(context.workspaceId, provider);
  } catch (error) {
    if (!(error instanceof CrmSourceError)) throw error;
    const where = WHERE[provider as keyof typeof WHERE];
    if (error.failure === "not_connected") throw connectionProblem(`${where} before pushing to ${label}.`);
    if (error.failure === "reauth") throw connectionProblem(provider === "pipedrive" ? `Pipedrive rejected the saved API token. ${where}, then try again.` : `${label} needs to be reconnected in Settings.`);
    throw connectionProblem(`${label} can't be reached right now. Try again shortly.`);
  }
}

/** The CRM refused this call for a reason only a person can put right, in words for them; null otherwise. */
async function standstill(db: Db, context: ActionContext, provider: string, error: unknown): Promise<string | null> {
  const { label, failure } = clientOf(provider);
  const status = failure(error)?.status;
  if (status === 401) {
    await crmAccess(db, context.config).expired(context.workspaceId, provider).catch(() => {});
    return provider === "pipedrive" ? "Pipedrive no longer accepts the saved API token. Save the current one in Settings → Integrations, then resume." : `${label} no longer accepts the connection. Reconnect it in Settings, then resume.`;
  }
  if (status === 403 && provider === "hubspot") return "The HubSpot connection isn't allowed to write these records. Reconnect HubSpot and grant access, then resume.";
  // Pipedrive answers 402 or 403 when the account's plan or the token's user may not write through the API.
  if (status === 403 || (provider === "pipedrive" && status === 402)) return `The ${label} account isn't allowed to write these records through its API. Check its plan and the token's user, then resume.`;
  return null;
}

async function properties(db: Db, context: Pick<ActionContext, "config" | "workspaceId">, provider: string, session: CrmSession, object: "contact" | "company"): Promise<HubSpotPushProperty[]> {
  const client = clientOf(provider);
  try {
    return await client.fields(session.accessToken, object);
  } catch (error) {
    const status = client.failure(error)?.status;
    if (status === 401 || status === 403) {
      if (status === 401) await crmAccess(db, context.config).expired(context.workspaceId, provider).catch(() => {});
      throw connectionProblem(status === 401 ? `${client.label} needs to be reconnected in Settings.` : `The ${client.label} connection isn't allowed to read these fields. Check its access.`);
    }
    throw connectionProblem(`${client.label} can't be reached right now. Try again shortly.`);
  }
}

/**
 * Whether this server may write a kind of record to the CRM at all. HubSpot hands over companies only when the
 * connection was made asking for `crm.objects.companies.write`, which needs HUBSPOT_COMPANY_WRITE_SCOPES=true (the
 * HubSpot app has to list it first). Without it a push would be refused by HubSpot halfway through a run.
 */
export function crmPushObjects(config: Pick<ActionContext["config"], "HUBSPOT_COMPANY_WRITE_SCOPES">, provider: string): ReadonlyArray<"contact" | "company"> {
  if (provider === "hubspot" && config.HUBSPOT_COMPANY_WRITE_SCOPES !== "true") return ["contact"];
  return ["contact", "company"];
}

/** What a mapping can be pointed at, for choosing fields before a run. */
export async function crmTarget(db: Db, context: Pick<ActionContext, "config" | "workspaceId">, provider: string, object: "contact" | "company"): Promise<CrmTarget> {
  const client = clientOf(provider);
  if (!crmPushObjects(context.config, provider).includes(object)) {
    // Said now, while the column is being set up, rather than by the CRM in the middle of a run.
    throw new WorkbookV2Error("CRM_OBJECT_UNAVAILABLE", 422, `Pushing companies to ${provider === "hubspot" ? "HubSpot" : provider} isn't available yet.`, { provider, object });
  }
  const session = await openCrm(db, context, provider);
  const all = await properties(db, context, provider, session, object);
  return {
    provider,
    object,
    requiredFields: client.requiredFields(object),
    fields: all.filter((p) => !p.readOnly).map(({ name, label, type }) => ({ name, label, type })),
  };
}

function assertProvider(provider: string) {
  if (!(CRM_PUSH_PROVIDERS as readonly string[]).includes(provider)) {
    throw new WorkbookV2Error("CRM_PROVIDER_UNAVAILABLE", 422, "Pushing to Salesforce isn't available yet: Skout can't connect to it. HubSpot and Pipedrive are supported.", { provider });
  }
}

/** The values a row would send, or why it sends nothing. */
function prepare(settings: CrmPushSettings, inputs: ActionInputs, keyField: string): { values: Record<string, string>; email?: string } | { skip: string } {
  const values: Record<string, string> = { ...inputs };
  let email: string | undefined;
  if (values.email && settings.object === "contact") {
    email = normalizedEmail(values.email);
    if (!email) return { skip: "invalid_email" };
    values.email = email;
  }
  if (keyField === "domain" && values.domain) values.domain = values.domain.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0]!;
  return Object.keys(values).length ? { values, ...(email ? { email } : {}) } : { skip: "nothing_to_push" };
}

export function crmPushAction(context: ActionContext, settings: CrmPushSettings): Action {
  const { workspaceId, config } = context;
  const { provider, object } = settings;
  // A provider no longer offered refuses at check(); clientOf is not called before.
  const client = () => clientOf(provider);
  const keyField = (CRM_PUSH_PROVIDERS as readonly string[]).includes(provider) ? client().keyField(object) : "email";
  let session: Promise<CrmSession> | null = null;
  const connected = (db: Db) => (session ??= openCrm(db, context, provider).catch((error) => {
    session = null;
    throw error;
  }));

  return {
    async check(db) {
      assertProvider(provider);
      const fields = await properties(db, { config, workspaceId }, provider, await connected(db), object);
      const writable = new Set(fields.filter((f) => !f.readOnly).map((f) => f.name));
      const wrong = settings.mapping.map((m) => m.crmField).filter((name) => !writable.has(name));
      if (wrong.length) {
        throw new WorkbookV2Error("INVALID_CRM_MAPPING", 422, `${client().label} has no writable ${settings.object} field called ${wrong.map((w) => `"${w}"`).join(", ")}. Change the mapping.`, { fields: wrong });
      }
      if (!settings.mapping.some((m) => m.crmField === keyField)) {
        throw new WorkbookV2Error("INVALID_CRM_MAPPING", 422, `Map the ${settings.object}'s ${keyField}: it is how an existing record is found, and what a new one needs.`, { requiredFields: [keyField] });
      }
      const missing = client().requiredFields(object).filter((group) => !group.some((field) => settings.mapping.some((m) => m.crmField === field)));
      if (missing.length) {
        throw new WorkbookV2Error("INVALID_CRM_MAPPING", 422, `${client().label} needs a ${missing.map((g) => g.join(" or ")).join(" and a ")} for every new ${object}. Map it.`, { requiredFields: missing.flat() });
      }
      return { target: `${client().label} ${provider === "hubspot" ? objectType(object) : object === "company" ? "organizations" : "people"}`, binding: (await connected(db)).accountId };
    },

    // What can be known without asking the CRM about each row; it may still refuse a row, or find two matches.
    async assess(db, rows) {
      const skipped = new Map<number, string>();
      const emails: Array<{ ref: number; kind: "email"; value: string }> = [];
      for (const { row, inputs } of rows) {
        const prepared = prepare(settings, inputs, keyField);
        if ("skip" in prepared) skipped.set(row.rowId, prepared.skip);
        else if (prepared.email) emails.push({ ref: row.rowId, kind: "email", value: prepared.email });
      }
      for (const rowId of await findOptedOut(db, workspaceId, emails)) skipped.set(rowId, "suppressed");
      return skipped;
    },

    async execute(db, row, inputs, commit): Promise<ActionResult | "committed"> {
      let open: CrmSession;
      try {
        open = await connected(db);
      } catch (error) {
        if (error instanceof WorkbookV2Error) return { outcome: "pause", reason: error.message };
        throw error;
      }
      const prepared = prepare(settings, inputs, keyField);
      if ("skip" in prepared) return { outcome: "skipped", code: prepared.skip };
      const { values, email } = prepared;
      if (email && (await findOptedOut(db, workspaceId, [{ ref: row.rowId, kind: "email", value: email }])).size) return { outcome: "skipped", code: "suppressed" };
      // The account this run was started for, and no other.
      const crm = client();
      if (context.binding && open.accountId !== context.binding) return { outcome: "pause", reason: `A different ${crm.label} account is connected now. Cancel this run and start a new one.` };

      const finish = async (recordId: string, done: "Created" | "Updated") => {
        await commit(async (tx) => {
          await auditAction(tx, context, "push_to_crm", row.rowId, { provider, object, recordId, result: done.toLowerCase() });
          return { outcome: "done", value: done, details: { provider, object, recordId } };
        });
        return "committed" as const;
      };

      // A record id means something only within the CRM account it came from.
      const ref = row.crmRef;
      const source = ref && ref.provider === provider && ref.object === settings.object && ref.accountId === open.accountId && typeof ref.id === "string" ? ref.id : null;
      try {
        if (source) {
          try {
            await crm.update(open.accessToken, object, source, values);
          } catch (error) {
            // The record the row came from is gone. Making another is not what "update the same record" means.
            if (crm.failure(error)?.status === 404) return { outcome: "error", code: "crm_record_missing" };
            throw error;
          }
          return finish(source, "Updated");
        }
        const match = values[keyField];
        if (!match) return { outcome: "skipped", code: keyField === "name" ? "needs_match_name" : "needs_match_key" };
        const key = and(
          eq(workbookCrmPushes.workspaceId, workspaceId),
          eq(workbookCrmPushes.provider, provider),
          eq(workbookCrmPushes.accountId, open.accountId),
          eq(workbookCrmPushes.object, settings.object),
          eq(workbookCrmPushes.matchKey, match.toLowerCase())
        );
        const [known] = await db.select().from(workbookCrmPushes).where(key);
        if (known?.recordId) {
          try {
            await crm.update(open.accessToken, object, known.recordId, values);
            return finish(known.recordId, "Updated");
          } catch (error) {
            if (crm.failure(error)?.status !== 404) throw error;
            // Deleted in the CRM since: forget it and look again.
            await db.delete(workbookCrmPushes).where(key);
          }
        }
        const remember = (recordId: string) =>
          db
            .insert(workbookCrmPushes)
            .values({ workspaceId, provider, accountId: open.accountId, object: settings.object, matchKey: match.toLowerCase(), recordId })
            .onConflictDoUpdate({ target: [workbookCrmPushes.workspaceId, workbookCrmPushes.provider, workbookCrmPushes.accountId, workbookCrmPushes.object, workbookCrmPushes.matchKey], set: { recordId, claimedAt: new Date() } });
        const update = async (recordId: string) => {
          await crm.update(open.accessToken, object, recordId, values);
          await remember(recordId);
          return finish(recordId, "Updated");
        };

        const found = await crm.find(open.accessToken, object, keyField, match);
        if (found.length > 1) return { outcome: "error", code: "ambiguous_match" };
        if (found.length === 1) return await update(found[0]!);

        // Checked only now: an existing person is updated without one.
        if (provider === "pipedrive" && object === "contact" && !values.name) return { outcome: "skipped", code: "needs_name" };
        const claimed = await db
          .insert(workbookCrmPushes)
          .values({ workspaceId, provider, accountId: open.accountId, object: settings.object, matchKey: match.toLowerCase() })
          .onConflictDoUpdate({
            target: [workbookCrmPushes.workspaceId, workbookCrmPushes.provider, workbookCrmPushes.accountId, workbookCrmPushes.object, workbookCrmPushes.matchKey],
            set: { claimedAt: new Date() },
            setWhere: sql`${workbookCrmPushes.recordId} IS NULL AND ${lte(workbookCrmPushes.claimedAt, new Date(Date.now() - CLAIM_MS))}`,
          })
          .returning({ claimedAt: workbookCrmPushes.claimedAt });
        if (!claimed.length) return { outcome: "error", code: "creation_unconfirmed" };
        let created: string;
        try {
          created = await crm.create(open.accessToken, object, values);
        } catch (error) {
          const failed = crm.failure(error);
          if (failed?.existingId) return await update(failed.existingId);
          // Refused outright, so nothing was made and the key is free again. Otherwise the claim stands.
          if (failed && failed.status < 500) await db.delete(workbookCrmPushes).where(key);
          throw error;
        }
        await remember(created);
        return finish(created, "Created");
      } catch (error) {
        const reason = await standstill(db, context, provider, error);
        if (reason) return { outcome: "pause", reason };
        const failed = crm.failure(error);
        if (failed?.status === 429) return { outcome: "retry", code: "crm_rate_limited", afterMs: failed.retryAfterMs };
        if (failed && failed.status < 500) return { outcome: "error", code: "crm_rejected" };
        // Only the kind of failure is logged: CRMs' messages quote the values sent.
        log.warn("CRM push failed", { runId: context.runId, rowId: row.rowId, provider, status: failed?.status, error: error instanceof Error ? error.name : "unknown" });
        return { outcome: "retry", code: "crm_unavailable" };
      }
    },
  };
}
