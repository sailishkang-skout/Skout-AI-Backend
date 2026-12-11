/**
 * §5.2 / §7.1 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) — see
 * docs/adr/0003-read-model-exceptions.md. ENR-02 captured people in the shared search index.
 *   - Tables touched directly: companies (owned by apps/crm)
 *     - read only (domain, employee_count, industry), batched per page of captured people
 *   - Owning service: apps/crm (apps/api has direct Postgres access via the shared instance)
 *   - Reason: a person capture has no company size; the company capture saved LinkedIn's
 *     headcount on the workspace's company record (capture-ingest.service.ts, itself an exception).
 *     Indexing joins the two by domain in one query so TAM and size filters see captured people.
 *   - Review date: revisit once apps/crm's internal API surface fully shipped (Wave 2)
 */
// LinkedIn profile captures in Search & Discover. Each captured person is indexed into the shared
// prospect search index, so every workspace finds them by name, headline, company, role, past
// company, school, skill or location. One document per person: a re-capture from any workspace
// refreshes it.
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema } from "@skout/db";
import {
  bulkUpsertProspects,
  ensureCaptureFieldMappings,
  type OpenSearchConfig,
  type ProspectDocument,
} from "@skout/opensearch";
import type { Env } from "../../config/env.js";
import { openSearchConfigFromEnv } from "../../lib/opensearch-config.js";
import { LINKEDIN_CAPTURE_SOURCE } from "../search.service.js";

const { prospectActivations, companies } = schema;

/** What the workspace's company record knows that a person capture does not. */
export interface CapturedCompanyFacts {
  industry?: string | null;
  employeeCount?: number | null;
}

type Json = Record<string, unknown>;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const list = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter((item): item is Json => !!item && typeof item === "object") : [];
const names = (values: unknown, key: string): string[] | undefined => {
  const out = [...new Set(list(values).map((item) => str(item[key])).filter((v): v is string => !!v))];
  return out.length ? out : undefined;
};

/** True when a prospect snapshot came from a LinkedIn profile capture. */
export function isLinkedinCapture(snapshot: Json): boolean {
  return snapshot.captureSource === "linkedin-public-profile" || !!str(snapshot.linkedinPublicId);
}

/** Hostnames reserved for examples and tests (RFC 2606/6761): never a real person's company. */
const RESERVED_EXAMPLE_HOST = /(?:^|\.)example(?:\.(?:com|net|org))?$|\.(?:test|invalid|localhost)$/i;

function hostOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim().toLowerCase();
  const at = v.lastIndexOf("@");
  if (at !== -1 && !v.includes("/")) return v.slice(at + 1);
  return v.replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/:?#]/)[0];
}

/**
 * True for a captured profile whose company website or email is on a reserved example domain
 * (initech-1a2b3c.example, sandbox.example, example.com): test data, which must never reach the
 * shared search index that every workspace searches.
 */
export function isExampleData(doc: Pick<ProspectDocument, "companyDomain" | "email">): boolean {
  return [doc.companyDomain, doc.email].some((v) => {
    const host = hostOf(v);
    return !!host && RESERVED_EXAMPLE_HOST.test(host);
  });
}

/** Search document for one captured person, built from the saved prospect snapshot. */
export function capturedPersonDocument(
  prospectId: string,
  companyId: string,
  snapshot: Json,
  updatedAt: Date = new Date(),
  company?: CapturedCompanyFacts
): ProspectDocument {
  const current = list(snapshot.currentCompanies)[0];
  const location = str(snapshot.locationName) ?? str(snapshot.location);
  const parts = (location ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  const doc: ProspectDocument = {
    prospectId,
    companyId,
    dataSource: LINKEDIN_CAPTURE_SOURCE,
    fullName: str(snapshot.fullName),
    title: str(snapshot.title) ?? str(current?.title),
    headline: str(snapshot.headline),
    seniority: str(snapshot.seniority)?.toLowerCase(),
    jobFunction: str(snapshot.jobFunction),
    email: str(snapshot.email),
    phone: str(snapshot.phone),
    linkedinUrl: str(snapshot.linkedinUrl),
    companyDomain: str(snapshot.companyDomain) ?? "",
    companyName: str(snapshot.companyName) ?? str(current?.name),
    industry: str(snapshot.industry) ?? str(company?.industry),
    // Only a company capture records headcount; a person capture never does.
    employeeCount: company?.employeeCount != null && company.employeeCount > 0 ? company.employeeCount : undefined,
    previousCompany: names(snapshot.previousCompanies, "name")?.join(", "),
    location,
    city: parts.length > 1 ? parts[0] : undefined,
    // "City, State, Country": the middle part is the state, so state filters can find the person.
    state: parts.length === 3 ? parts[1] : undefined,
    country: str(snapshot.locationCountry) ?? (parts.length > 1 ? parts[parts.length - 1] : undefined),
    skills: names(snapshot.skills, "name"),
    schools: names(snapshot.educations, "school"),
    updatedAt: updatedAt.toISOString(),
  };
  return Object.fromEntries(Object.entries(doc).filter(([, v]) => v !== undefined)) as ProspectDocument;
}

const companyKey = (workspaceId: string | null | undefined, snapshot: Json): string =>
  `${workspaceId ?? ""}|${(str(snapshot.companyDomain) ?? "").toLowerCase()}`;

/**
 * The size and industry each person's company record holds, found by the company's domain in
 * the person's workspace (a captured person's activation is keyed by that domain). Company
 * captures save LinkedIn's headcount there; without it, captured people had no size in search.
 */
async function companyFactsFor(
  db: Db,
  rows: { workspaceId?: string | null; snapshot: unknown }[]
): Promise<Map<string, CapturedCompanyFacts>> {
  const out = new Map<string, CapturedCompanyFacts>();
  const domains = [...new Set(rows.map((row) => str(((row.snapshot ?? {}) as Json).companyDomain)?.toLowerCase()).filter((d): d is string => !!d && d.includes(".") && !d.endsWith(".local")))];
  const workspaces = [...new Set(rows.map((row) => row.workspaceId).filter((w): w is string => !!w))];
  if (!domains.length || !workspaces.length) return out;
  const found = await db
    .select({ workspaceId: companies.workspaceId, domain: companies.domain, employeeCount: companies.employeeCount, industry: companies.industry })
    .from(companies)
    .where(and(inArray(companies.workspaceId, workspaces), inArray(sql`lower(${companies.domain})`, domains)));
  for (const company of found) {
    if (!company.domain) continue;
    const key = `${company.workspaceId}|${company.domain.toLowerCase()}`;
    const seen = out.get(key);
    // Several records for one domain: keep the one that knows the most.
    if (!seen || (seen.employeeCount == null && company.employeeCount != null)) out.set(key, company);
  }
  return out;
}

let mappingsReady: Promise<void> | null = null;

/**
 * Indexes captured people: the given prospects, or every captured profile when `prospectIds` is
 * omitted (backfill). Captures are shared across workspaces, so `workspaceId` may be null to
 * cover every workspace (the global backfill). Returns how many documents were written.
 */
export async function indexCapturedPeople(
  db: Db,
  cfg: OpenSearchConfig,
  workspaceId: string | null,
  prospectIds?: string[]
): Promise<{ indexed: number; failed: number }> {
  if (prospectIds && !prospectIds.length) return { indexed: 0, failed: 0 };
  mappingsReady ??= ensureCaptureFieldMappings(cfg).catch((error) => {
    mappingsReady = null;
    throw error;
  });
  await mappingsReady;

  let indexed = 0;
  let failed = 0;
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const rows = await db
      .select({
        prospectId: prospectActivations.prospectId,
        companyId: prospectActivations.companyId,
        workspaceId: prospectActivations.workspaceId,
        snapshot: prospectActivations.snapshot,
        updatedAt: prospectActivations.updatedAt,
      })
      .from(prospectActivations)
      .where(
        and(
          workspaceId ? eq(prospectActivations.workspaceId, workspaceId) : undefined,
          prospectIds
            ? inArray(prospectActivations.prospectId, prospectIds)
            : sql`(${prospectActivations.snapshot} ->> 'captureSource' = 'linkedin-public-profile' or ${prospectActivations.snapshot} ? 'linkedinPublicId')`
        )
      )
      // workspaceId breaks ties so offset paging stays stable when several workspaces hold the same person.
      .orderBy(prospectActivations.prospectId, prospectActivations.workspaceId)
      .limit(pageSize)
      .offset(offset);
    const captured = rows.filter((row) => isLinkedinCapture((row.snapshot ?? {}) as Json));
    const facts = await companyFactsFor(db, captured);
    const docs = captured
      .map((row) =>
        capturedPersonDocument(
          row.prospectId,
          row.companyId ?? row.prospectId,
          (row.snapshot ?? {}) as Json,
          row.updatedAt,
          facts.get(companyKey(row.workspaceId, (row.snapshot ?? {}) as Json))
        )
      )
      .filter((doc) => doc.fullName && !isExampleData(doc));
    const result = await bulkUpsertProspects(cfg, docs);
    indexed += result.ingested;
    failed += result.failed;
    if (rows.length < pageSize) break;
  }
  return { indexed, failed };
}

/**
 * Makes people a capture just saved findable in Search & Discover. Every capture path calls this
 * (profile, company people list, Sales Navigator search, automatic queue): without it the people
 * sit in CRM Contacts while prospect search falls through to paid vendors. A no-op when no search
 * index is configured, and a failure is reported through `onError`, never thrown, so it never
 * fails the capture.
 */
export async function indexCapturesForSearch(
  db: Db,
  env: Env,
  workspaceId: string,
  prospectIds: string[],
  onError: (error: unknown) => void
): Promise<void> {
  const cfg = openSearchConfigFromEnv(env);
  if (!cfg || !prospectIds.length) return;
  await indexCapturedPeople(db, cfg, workspaceId, prospectIds).then(
    () => undefined,
    (error: unknown) => onError(error)
  );
}
