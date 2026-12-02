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
import { findOptedOut } from "./cops-can-contact.js";
import { auditAction, type Action, type ActionContext, type ActionInputs, type ActionResult } from "./workbook-actions.service.js";
import { normalizedEmail } from "./workbook-person.service.js";
import { WorkbookV2Error } from "./workbook-v2.service.js";

/**
 * Pushing a row to a CRM (WB2-064; Workbooks PRD ACT-3). A row that came from the same CRM account updates the record
 * it came from. Any other row updates the record matching its email (contact) or domain (company), and makes one only
 * when there is none. HubSpot only: no Salesforce or Pipedrive connection exists yet.
 *
 * Never two records for one key: before creating, the key is claimed in `workbook_crm_pushes`. If a creation's outcome
 * is unknown (the answer was lost), the claim stays, and until HubSpot's search has had time to show the record, the
 * row says so instead of creating again.
 */
const { workbookCrmPushes } = schema;
const log = createLogger("workbook-crm-push");

export const CRM_PUSH_PROVIDERS = ["hubspot"] as const;
/** How long an unanswered creation blocks another for the same key. HubSpot's search lags behind writes by far less. */
export const CLAIM_MS = 15 * 60_000;

const objectType = (object: "contact" | "company"): HubSpotPushObject => (object === "company" ? "companies" : "contacts");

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

async function openHubSpot(db: Db, context: Pick<ActionContext, "config" | "workspaceId">): Promise<CrmSession> {
  try {
    return await crmAccess(db, context.config).open(context.workspaceId, "hubspot");
  } catch (error) {
    if (!(error instanceof CrmSourceError)) throw error;
    if (error.failure === "not_connected") throw connectionProblem("Connect HubSpot in Settings before pushing to it.");
    if (error.failure === "reauth") throw connectionProblem("HubSpot needs to be reconnected in Settings.");
    throw connectionProblem("HubSpot can't be reached right now. Try again shortly.");
  }
}

/** The CRM refused this call for a reason only a person can put right, in words for them; null otherwise. */
async function standstill(db: Db, context: ActionContext, error: unknown): Promise<string | null> {
  if (!(error instanceof HubSpotApiError)) return null;
  if (error.status === 401) {
    await crmAccess(db, context.config).expired(context.workspaceId, "hubspot").catch(() => {});
    return "HubSpot no longer accepts the connection. Reconnect it in Settings, then resume.";
  }
  if (error.status === 403) return "The HubSpot connection isn't allowed to write these records. Reconnect HubSpot and grant access, then resume.";
  return null;
}

async function properties(db: Db, context: Pick<ActionContext, "config" | "workspaceId">, session: CrmSession, object: "contact" | "company"): Promise<HubSpotPushProperty[]> {
  try {
    return await fetchHubSpotPushProperties(session.accessToken, objectType(object));
  } catch (error) {
    if (error instanceof HubSpotApiError && (error.status === 401 || error.status === 403)) {
      if (error.status === 401) await crmAccess(db, context.config).expired(context.workspaceId, "hubspot").catch(() => {});
      throw connectionProblem(error.status === 401 ? "HubSpot needs to be reconnected in Settings." : "The HubSpot connection isn't allowed to read these fields. Reconnect HubSpot and grant access.");
    }
    throw connectionProblem("HubSpot can't be reached right now. Try again shortly.");
  }
}

/** What a mapping can be pointed at, for choosing fields before a run. */
export async function crmTarget(db: Db, context: Pick<ActionContext, "config" | "workspaceId">, provider: string, object: "contact" | "company"): Promise<CrmTarget> {
  assertProvider(provider);
  const session = await openHubSpot(db, context);
  const all = await properties(db, context, session, object);
  return {
    provider,
    object,
    requiredFields: REQUIRED_FIELDS[object].map((group) => [...group]),
    fields: all.filter((p) => !p.readOnly).map(({ name, label, type }) => ({ name, label, type })),
  };
}

function assertProvider(provider: string) {
  if (!(CRM_PUSH_PROVIDERS as readonly string[]).includes(provider)) {
    throw new WorkbookV2Error("CRM_PROVIDER_UNAVAILABLE", 422, "Pushing to Salesforce and Pipedrive isn't available yet: Skout can't connect to them. HubSpot is supported.", { provider });
  }
}

/** The values a row would send, or why it sends nothing. */
function prepare(settings: CrmPushSettings, inputs: ActionInputs): { values: Record<string, string>; email?: string } | { skip: string } {
  const values: Record<string, string> = { ...inputs };
  let email: string | undefined;
  if (values.email && settings.object === "contact") {
    email = normalizedEmail(values.email);
    if (!email) return { skip: "invalid_email" };
    values.email = email;
  }
  if (values.domain) values.domain = values.domain.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0]!;
  return Object.keys(values).length ? { values, ...(email ? { email } : {}) } : { skip: "nothing_to_push" };
}

export function crmPushAction(context: ActionContext, settings: CrmPushSettings): Action {
  const { workspaceId, config } = context;
  const type = objectType(settings.object);
  const keyField = settings.object === "company" ? "domain" : "email";
  let session: Promise<CrmSession> | null = null;
  const connected = (db: Db) => (session ??= openHubSpot(db, context).catch((error) => {
    session = null;
    throw error;
  }));

  return {
    async check(db) {
      assertProvider(settings.provider);
      const fields = await properties(db, { config, workspaceId }, await connected(db), settings.object);
      const writable = new Set(fields.filter((f) => !f.readOnly).map((f) => f.name));
      const wrong = settings.mapping.map((m) => m.crmField).filter((name) => !writable.has(name));
      if (wrong.length) {
        throw new WorkbookV2Error("INVALID_CRM_MAPPING", 422, `HubSpot has no writable ${settings.object} field called ${wrong.map((w) => `"${w}"`).join(", ")}. Change the mapping.`, { fields: wrong });
      }
      if (!settings.mapping.some((m) => m.crmField === keyField)) {
        throw new WorkbookV2Error("INVALID_CRM_MAPPING", 422, `Map the ${settings.object}'s ${keyField}: it is how an existing record is found, and what a new one needs.`, { requiredFields: [keyField] });
      }
      return { target: `HubSpot ${type}`, binding: (await connected(db)).accountId };
    },

    // What can be known without asking HubSpot about each row; it may still refuse a row, or find two matches.
    async assess(db, rows) {
      const skipped = new Map<number, string>();
      const emails: Array<{ ref: number; kind: "email"; value: string }> = [];
      for (const { row, inputs } of rows) {
        const prepared = prepare(settings, inputs);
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
      const prepared = prepare(settings, inputs);
      if ("skip" in prepared) return { outcome: "skipped", code: prepared.skip };
      const { values, email } = prepared;
      if (email && (await findOptedOut(db, workspaceId, [{ ref: row.rowId, kind: "email", value: email }])).size) return { outcome: "skipped", code: "suppressed" };
      // The account this run was started for, and no other.
      if (context.binding && open.accountId !== context.binding) return { outcome: "pause", reason: "A different HubSpot account is connected now. Cancel this run and start a new one." };

      const finish = async (recordId: string, done: "Created" | "Updated") => {
        await commit(async (tx) => {
          await auditAction(tx, context, "push_to_crm", row.rowId, { provider: "hubspot", object: settings.object, recordId, result: done.toLowerCase() });
          return { outcome: "done", value: done, details: { provider: "hubspot", object: settings.object, recordId } };
        });
        return "committed" as const;
      };

      // A record id means something only within the CRM account it came from.
      const ref = row.crmRef;
      const source = ref && ref.provider === "hubspot" && ref.object === settings.object && ref.accountId === open.accountId && typeof ref.id === "string" ? ref.id : null;
      try {
        if (source) {
          try {
            await updateHubSpotRecord(open.accessToken, type, source, values);
          } catch (error) {
            // The record the row came from is gone. Making another is not what "update the same record" means.
            if (error instanceof HubSpotApiError && error.status === 404) return { outcome: "error", code: "crm_record_missing" };
            throw error;
          }
          return finish(source, "Updated");
        }
        const match = values[keyField];
        if (!match) return { outcome: "skipped", code: "needs_match_key" };
        const key = and(
          eq(workbookCrmPushes.workspaceId, workspaceId),
          eq(workbookCrmPushes.provider, "hubspot"),
          eq(workbookCrmPushes.accountId, open.accountId),
          eq(workbookCrmPushes.object, settings.object),
          eq(workbookCrmPushes.matchKey, match.toLowerCase())
        );
        const [known] = await db.select().from(workbookCrmPushes).where(key);
        if (known?.recordId) {
          try {
            await updateHubSpotRecord(open.accessToken, type, known.recordId, values);
            return finish(known.recordId, "Updated");
          } catch (error) {
            if (!(error instanceof HubSpotApiError && error.status === 404)) throw error;
            // Deleted in HubSpot since: forget it and look again.
            await db.delete(workbookCrmPushes).where(key);
          }
        }
        const remember = (recordId: string) =>
          db
            .insert(workbookCrmPushes)
            .values({ workspaceId, provider: "hubspot", accountId: open.accountId, object: settings.object, matchKey: match.toLowerCase(), recordId })
            .onConflictDoUpdate({ target: [workbookCrmPushes.workspaceId, workbookCrmPushes.provider, workbookCrmPushes.accountId, workbookCrmPushes.object, workbookCrmPushes.matchKey], set: { recordId, claimedAt: new Date() } });
        const update = async (recordId: string) => {
          await updateHubSpotRecord(open.accessToken, type, recordId, values);
          await remember(recordId);
          return finish(recordId, "Updated");
        };

        const found = await findHubSpotIds(open.accessToken, type, keyField, match);
        if (found.length > 1) return { outcome: "error", code: "ambiguous_match" };
        if (found.length === 1) return await update(found[0]!);

        const claimed = await db
          .insert(workbookCrmPushes)
          .values({ workspaceId, provider: "hubspot", accountId: open.accountId, object: settings.object, matchKey: match.toLowerCase() })
          .onConflictDoUpdate({
            target: [workbookCrmPushes.workspaceId, workbookCrmPushes.provider, workbookCrmPushes.accountId, workbookCrmPushes.object, workbookCrmPushes.matchKey],
            set: { claimedAt: new Date() },
            setWhere: sql`${workbookCrmPushes.recordId} IS NULL AND ${lte(workbookCrmPushes.claimedAt, new Date(Date.now() - CLAIM_MS))}`,
          })
          .returning({ claimedAt: workbookCrmPushes.claimedAt });
        if (!claimed.length) return { outcome: "error", code: "creation_unconfirmed" };
        let created: string;
        try {
          created = await createHubSpotRecord(open.accessToken, type, values);
        } catch (error) {
          if (error instanceof HubSpotApiError && error.existingId) return await update(error.existingId);
          // Refused outright, so nothing was made and the key is free again. Otherwise the claim stands.
          if (error instanceof HubSpotRateLimitError || (error instanceof HubSpotApiError && error.status < 500)) await db.delete(workbookCrmPushes).where(key);
          throw error;
        }
        await remember(created);
        return finish(created, "Created");
      } catch (error) {
        const reason = await standstill(db, context, error);
        if (reason) return { outcome: "pause", reason };
        if (error instanceof HubSpotRateLimitError) return { outcome: "retry", code: "crm_rate_limited", afterMs: error.retryAfterMs };
        if (error instanceof HubSpotApiError && error.status < 500) return { outcome: "error", code: "crm_rejected" };
        // Only the kind of failure is logged: HubSpot's messages quote the values sent.
        log.warn("CRM push failed", { runId: context.runId, rowId: row.rowId, status: error instanceof HubSpotApiError ? error.status : undefined, error: error instanceof Error ? error.name : "unknown" });
        return { outcome: "retry", code: "crm_unavailable" };
      }
    },
  };
}
