/**
 * §5.2 / §7.1 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) — see
 * docs/adr/0003-read-model-exceptions.md. ENR-03 research read model and delete cascade.
 *   - Tables touched directly: contacts, companies (both owned by apps/crm)
 *     - read; write only on delete (soft-delete of capture-created contacts, company removal)
 *   - Owning service: apps/crm (apps/api has direct Postgres access via the shared instance)
 *   - Reason: the research views join captured identity, activation snapshots, discovery
 *     edges and the Evidence Ledger with the CRM record in one query per page; same boundary
 *     as ENR-01/ENR-02 (prospect-crm-link.service.ts, capture-ingest.service.ts).
 *   - Review date: revisit once apps/crm's internal API surface fully shipped (Wave 2)
 */
import { and, count, desc, eq, exists, gte, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@skout/db";
import { schema } from "@skout/db";
import { recordPrivilegedAction } from "@skout/auth";
import { jobRoleCounts } from "./company-jobs.service.js";
import { resolveCompanyCountry } from "./company-country.js";
import { cleanCompanyName, normalizedCompanyName, prospectIdForCanonicalKey, publicIdFromProfileUrl } from "./capture-identity.js";
import { deleteCaptureEvidence } from "./capture-evidence.js";
import { auditErasure, erasureSubject, eraseFromImportFiles, eraseFromWorkbooks, eraseFromExportsAfter } from "../workbook-erasure.service.js";
import { eraseFromApiRecords } from "../api-datum-cache.service.js";
import type { ImportStorage } from "../workbook-import-storage.js";
import { scanImportsUnderWay, stopImportsThatCouldRestore } from "../workbook-import-deletion.js";
import { housekeepImport } from "../workbook-import-runner.js";
import { CaptureError, type CaptureActor } from "./capture-ingest.service.js";

const {
  companies,
  contacts,
  prospectActivations,
  lists,
  listMembers,
  asyncJobs,
  enrichmentJobs,
  skoutEvents,
  companyPersonDiscoveries,
  enrichmentSnapshots,
  enrichmentChangeEvents,
  enrichmentIdentities,
  enrichmentCaptureRuns,
  evidenceLedger,
} = schema;

type Json = Record<string, unknown>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const CANDIDATE_PAGE_SIZE = 15;
export const EVIDENCE_SCHEMA_VERSION = 1;

// ── Evidence facts ────────────────────────────────────────────────────────────

export interface EvidenceFact {
  evidenceId: string;
  attribute: string;
  value: unknown;
  source: string;
  sourceUrl: string | null;
  /** When the fact was seen on its source page. */
  observedAt: string;
  /** When Skout last captured it. */
  capturedAt: string;
  confidence: number;
  state: "verified" | "discovery" | "unverified";
  method: string | null;
  freshnessExpiresAt: string | null;
  stale: boolean;
  /** Verified and fresh: safe to state as a fact in a draft. Anything else needs hedging or review. */
  usableForClaims: boolean;
}

type EvidenceRow = typeof evidenceLedger.$inferSelect;

function toFact(row: EvidenceRow, now = Date.now()): EvidenceFact {
  const state = row.validation === "verified" || row.validation === "discovery" ? row.validation : "unverified";
  const stale = row.freshnessExpiresAt ? row.freshnessExpiresAt.getTime() < now : false;
  return {
    evidenceId: row.id,
    attribute: row.attribute,
    value: row.value,
    source: row.source,
    sourceUrl: row.sourceUrl,
    observedAt: row.observedAt.toISOString(),
    capturedAt: row.retrievedAt.toISOString(),
    confidence: row.confidence,
    state,
    method: row.method,
    freshnessExpiresAt: row.freshnessExpiresAt?.toISOString() ?? null,
    stale,
    usableForClaims: state === "verified" && !stale,
  };
}

const STATE_RANK = { verified: 2, discovery: 1, unverified: 0 } as const;

/** One fact per attribute: a verified observation beats a discovery card, then the newest wins. */
export function currentFacts(rows: EvidenceRow[]): EvidenceFact[] {
  const best = new Map<string, EvidenceFact>();
  for (const row of rows) {
    const fact = toFact(row);
    const held = best.get(fact.attribute);
    if (
      !held ||
      STATE_RANK[fact.state] > STATE_RANK[held.state] ||
      (STATE_RANK[fact.state] === STATE_RANK[held.state] && fact.observedAt > held.observedAt)
    ) {
      best.set(fact.attribute, fact);
    }
  }
  return [...best.values()].sort((a, b) => a.attribute.localeCompare(b.attribute));
}

async function evidenceRows(db: Db, workspaceId: string, entityType: string, entityId: string): Promise<EvidenceRow[]> {
  return db
    .select()
    .from(evidenceLedger)
    .where(and(eq(evidenceLedger.workspaceId, workspaceId), eq(evidenceLedger.entityType, entityType), eq(evidenceLedger.entityId, entityId)))
    .orderBy(desc(evidenceLedger.observedAt))
    .limit(500);
}

// ── People ────────────────────────────────────────────────────────────────────

export interface PersonSummary {
  prospectId: string;
  contactId: string | null;
  fullName: string | null;
  headline: string | null;
  title: string | null;
  companyId: string | null;
  companyName: string | null;
  location: string | null;
  /** Email and phone from the CRM contact (e.g. read from LinkedIn Contact info). */
  email: string | null;
  phone: string | null;
  /** A real public profile URL, or null. Never derived from a Sales lead id. */
  linkedinUrl: string | null;
  salesNavigatorLeadUrl: string | null;
  identity: "public_profile" | "sales_lead" | "none";
  employmentState: "verified" | "candidate" | "unknown";
  seniority: string | null;
  jobFunction: string | null;
  captureSource: string | null;
  sourceUrl: string | null;
  capturedAt: string;
  /** Registered by URL only; no profile content has been captured yet. */
  pendingCapture: boolean;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);

// Dates, durations and "Present" were once captured as a location; never show them as one.
const DATE_OR_DURATION = /^(?:present|current|now)$|\b(?:19|20)\d{2}\b|\b\d+\s*(?:yrs?|years?|mos?|months?)\b|\bpresent\b/i;
const place = (value: unknown): string | null => {
  const candidate = text(value)?.trim();
  return candidate && !DATE_OR_DURATION.test(candidate) ? candidate : null;
};
/** Profile location, else the current job's location. */
function personLocation(snapshot: Json): string | null {
  const direct = place(snapshot.location) ?? place(snapshot.locationName);
  if (direct) return direct;
  const jobs = Array.isArray(snapshot.currentCompanies) ? snapshot.currentCompanies : [];
  for (const job of jobs) {
    const location = place((job as Json | null)?.location);
    if (location) return location;
  }
  return null;
}

export function toPersonSummary(row: {
  prospectId: string;
  snapshot: unknown;
  updatedAt: Date;
  contactId: string | null;
  contactTitle: string | null;
  contactLinkedinUrl: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  employmentStatus: string | null;
  companyId: string | null;
  companyName: string | null;
}): PersonSummary {
  const snapshot = (row.snapshot ?? {}) as Json;
  const publicUrl = [text(snapshot.linkedinUrl), row.contactLinkedinUrl].find((url) => url && publicIdFromProfileUrl(url)) ?? null;
  const salesNavigatorLeadUrl = text(snapshot.salesNavigatorLeadUrl);
  const fullName = text(snapshot.fullName);
  return {
    prospectId: row.prospectId,
    contactId: row.contactId,
    fullName,
    headline: text(snapshot.headline),
    title: text(snapshot.title) ?? row.contactTitle,
    companyId: row.companyId,
    companyName: row.companyName ?? text(snapshot.companyName),
    location: personLocation(snapshot),
    email: text(row.contactEmail) ?? text(snapshot.email),
    phone: text(row.contactPhone) ?? text(snapshot.phone),
    linkedinUrl: publicUrl,
    salesNavigatorLeadUrl,
    identity: publicUrl ? "public_profile" : salesNavigatorLeadUrl ? "sales_lead" : "none",
    employmentState:
      row.employmentStatus === "verified_employment" && row.companyId ? "verified" : row.companyId || text(snapshot.companyName) ? "candidate" : "unknown",
    seniority: text(snapshot.seniority),
    jobFunction: text(snapshot.jobFunction),
    captureSource: text(snapshot.captureSource),
    sourceUrl: text(snapshot.sourceUrl),
    capturedAt: text(snapshot.capturedAt) ?? row.updatedAt.toISOString(),
    pendingCapture: !fullName,
  };
}

export interface PeopleFilters {
  q?: string;
  state?: "verified" | "candidate";
  identity?: "public_profile" | "sales_lead";
  companyId?: string;
  department?: string;
  seniority?: string;
  page: number;
  pageSize: number;
}

const like = (value: string) => `%${value.trim().replace(/[\\%_]/g, "\\$&")}%`;
const snap = (key: string) => sql`${prospectActivations.snapshot}->>${key}`;
const PUBLIC_URL_SQL = sql`(${contacts.linkedinUrl} ~* 'linkedin\\.com/in/[^/]+' or ${snap("linkedinUrl")} ~* 'linkedin\\.com/in/[^/]+')`;
const VERIFIED_SQL = sql`(${contacts.employmentStatus} = 'verified_employment' and ${contacts.companyId} is not null)`;

export function personFilters(filters: Omit<PeopleFilters, "page" | "pageSize">): SQL[] {
  const where: SQL[] = [];
  if (filters.q?.trim()) {
    const pattern = like(filters.q);
    where.push(
      sql`(${snap("fullName")} ilike ${pattern} or ${snap("headline")} ilike ${pattern} or ${snap("title")} ilike ${pattern} or ${snap("companyName")} ilike ${pattern} or ${companies.name} ilike ${pattern})`
    );
  }
  if (filters.state === "verified") where.push(VERIFIED_SQL);
  if (filters.state === "candidate") where.push(sql`not coalesce(${VERIFIED_SQL}, false)`);
  if (filters.identity === "public_profile") where.push(PUBLIC_URL_SQL);
  if (filters.identity === "sales_lead") {
    where.push(sql`(${snap("salesNavigatorLeadUrl")} is not null and not coalesce(${PUBLIC_URL_SQL}, false))`);
  }
  if (filters.companyId) where.push(eq(contacts.companyId, filters.companyId));
  if (filters.department?.trim()) {
    const pattern = like(filters.department);
    where.push(sql`(${snap("jobFunction")} ilike ${pattern} or ${snap("title")} ilike ${pattern} or ${snap("headline")} ilike ${pattern})`);
  }
  if (filters.seniority?.trim()) {
    const pattern = like(filters.seniority);
    where.push(sql`(${snap("seniority")} ilike ${pattern} or ${snap("title")} ilike ${pattern} or ${snap("headline")} ilike ${pattern})`);
  }
  return where;
}

export const personColumns = {
  prospectId: prospectActivations.prospectId,
  snapshot: prospectActivations.snapshot,
  updatedAt: prospectActivations.updatedAt,
  contactId: contacts.id,
  contactTitle: contacts.title,
  contactLinkedinUrl: contacts.linkedinUrl,
  contactEmail: contacts.email,
  contactPhone: contacts.phone,
  employmentStatus: contacts.employmentStatus,
  companyId: companies.id,
  companyName: companies.name,
};

/** People = workspace prospect activations, joined to their CRM contact and current company. */
export function peopleFrom<T extends { from: (table: typeof prospectActivations) => any }>(query: T) {
  return query
    .from(prospectActivations)
    .leftJoin(
      contacts,
      and(
        eq(contacts.workspaceId, prospectActivations.workspaceId),
        eq(contacts.sourceProspectId, prospectActivations.prospectId),
        isNull(contacts.deletedAt)
      )
    )
    .leftJoin(companies, and(eq(companies.id, contacts.companyId), isNull(companies.deletedAt)));
}

export async function listPeople(db: Db, workspaceId: string, filters: PeopleFilters) {
  const where = and(eq(prospectActivations.workspaceId, workspaceId), ...personFilters(filters));
  const [totals] = await peopleFrom(db.select({ total: count() })).where(where);
  const rows = await peopleFrom(db.select(personColumns))
    .where(where)
    .orderBy(desc(prospectActivations.updatedAt), prospectActivations.prospectId)
    .limit(filters.pageSize)
    .offset((filters.page - 1) * filters.pageSize);
  return {
    people: (rows as Parameters<typeof toPersonSummary>[0][]).map(toPersonSummary),
    total: Number((totals as { total: number } | undefined)?.total ?? 0),
    page: filters.page,
    pageSize: filters.pageSize,
  };
}

export async function getPerson(db: Db, workspaceId: string, prospectId: string) {
  const [row] = await peopleFrom(db.select(personColumns))
    .where(and(eq(prospectActivations.workspaceId, workspaceId), eq(prospectActivations.prospectId, prospectId)))
    .limit(1);
  if (!row) return null;
  const summary = toPersonSummary(row as Parameters<typeof toPersonSummary>[0]);
  const snapshot = ((row as { snapshot: unknown }).snapshot ?? {}) as Json;
  const list = (key: string) => (Array.isArray(snapshot[key]) ? (snapshot[key] as unknown[]) : []);

  const [rows, changes, candidateCompanies, identityKeys] = await Promise.all([
    evidenceRows(db, workspaceId, "prospect", prospectId),
    db
      .select()
      .from(enrichmentChangeEvents)
      .where(
        and(
          eq(enrichmentChangeEvents.workspaceId, workspaceId),
          eq(enrichmentChangeEvents.entityType, "person"),
          eq(enrichmentChangeEvents.entityId, prospectId)
        )
      )
      .orderBy(desc(enrichmentChangeEvents.detectedAt))
      .limit(50),
    summary.contactId
      ? db
          .select({
            companyId: companies.id,
            companyName: companies.name,
            source: companyPersonDiscoveries.source,
            capturedAt: companyPersonDiscoveries.capturedAt,
          })
          .from(companyPersonDiscoveries)
          .innerJoin(companies, eq(companies.id, companyPersonDiscoveries.companyId))
          .where(and(eq(companyPersonDiscoveries.workspaceId, workspaceId), eq(companyPersonDiscoveries.contactId, summary.contactId)))
      : Promise.resolve([]),
    summary.contactId
      ? db
          .select({ key: enrichmentIdentities.canonicalKey })
          .from(enrichmentIdentities)
          .where(
            and(
              eq(enrichmentIdentities.workspaceId, workspaceId),
              eq(enrichmentIdentities.entityType, "person"),
              eq(enrichmentIdentities.entityId, summary.contactId)
            )
          )
      : Promise.resolve([]),
  ]);

  const facts = currentFacts(rows);
  return {
    ...summary,
    summary: text(snapshot.summary) ?? text(snapshot.about),
    connectionsCount: typeof snapshot.connectionsCount === "number" ? snapshot.connectionsCount : null,
    followersCount: typeof snapshot.followersCount === "number" ? snapshot.followersCount : null,
    website: text(snapshot.website),
    websites: list("websites"),
    /** What the capture's verification scan concluded (statuses, sections, what was not found). */
    verification: (snapshot.verification as Json | undefined) ?? null,
    relationshipContext: (snapshot.relationshipContext as Json | undefined) ?? null,
    experience: { current: list("currentCompanies"), previous: list("previousCompanies") },
    educations: list("educations"),
    skills: list("skills"),
    certifications: list("certifications"),
    languages: list("languages"),
    recommendations: list("recommendations"),
    volunteerExperiences: list("volunteerExperiences"),
    honors: list("honors"),
    publications: list("publications"),
    /** Company the enrich action needs; a capture placeholder when no real domain is known. */
    companyDomain: text(snapshot.companyDomain),
    identityKeys: identityKeys.map((identity) => identity.key),
    candidateCompanies: candidateCompanies.map((item) => ({ ...item, capturedAt: item.capturedAt.toISOString() })),
    facts,
    evidence: rows.slice(0, 100).map((evidence) => toFact(evidence)),
    changes: changes.map(toChange),
    freshness: {
      capturedAt: summary.capturedAt,
      stale: facts.length > 0 && facts.every((fact) => fact.stale),
    },
  };
}

type ChangeRow = typeof enrichmentChangeEvents.$inferSelect;

function toChange(row: ChangeRow) {
  return {
    id: row.id,
    entityType: row.entityType,
    entityId: row.entityId,
    field: row.field,
    changeType: row.changeType,
    oldValue: row.oldValue,
    newValue: row.newValue,
    isJobChange: row.isJobChange,
    detectedAt: row.detectedAt.toISOString(),
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    reviewedBy: row.reviewedBy,
  };
}

// ── Companies ─────────────────────────────────────────────────────────────────

export async function companyPeopleCounts(db: Db, workspaceId: string, companyIds: string[]) {
  if (!companyIds.length) return new Map<string, { verified: number; candidates: number }>();
  const [verified, discovered] = await Promise.all([
    db
      .select({ companyId: contacts.companyId, total: count() })
      .from(contacts)
      .where(
        and(
          eq(contacts.workspaceId, workspaceId),
          inArray(contacts.companyId, companyIds),
          eq(contacts.employmentStatus, "verified_employment"),
          isNull(contacts.deletedAt)
        )
      )
      .groupBy(contacts.companyId),
    db
      .select({ companyId: companyPersonDiscoveries.companyId, total: count() })
      .from(companyPersonDiscoveries)
      .innerJoin(contacts, and(eq(contacts.id, companyPersonDiscoveries.contactId), isNull(contacts.deletedAt)))
      .where(
        and(
          eq(companyPersonDiscoveries.workspaceId, workspaceId),
          inArray(companyPersonDiscoveries.companyId, companyIds),
          sql`not (${contacts.employmentStatus} = 'verified_employment' and ${contacts.companyId} = ${companyPersonDiscoveries.companyId})`
        )
      )
      .groupBy(companyPersonDiscoveries.companyId),
  ]);
  const counts = new Map(companyIds.map((id) => [id, { verified: 0, candidates: 0 }]));
  for (const row of verified) if (row.companyId) counts.get(row.companyId)!.verified = Number(row.total);
  for (const row of discovered) counts.get(row.companyId)!.candidates = Number(row.total);
  return counts;
}

export async function listCompanies(db: Db, workspaceId: string, filters: { q?: string; page: number; pageSize: number }) {
  const where = and(
    eq(companies.workspaceId, workspaceId),
    isNull(companies.deletedAt),
    ...(filters.q?.trim()
      ? [sql`(${companies.name} ilike ${like(filters.q)} or ${companies.domain} ilike ${like(filters.q)} or ${companies.industry} ilike ${like(filters.q)})`]
      : [])
  );
  const [totals] = await db.select({ total: count() }).from(companies).where(where);
  const rows = await db
    .select()
    .from(companies)
    .where(where)
    .orderBy(desc(companies.updatedAt), companies.id)
    .limit(filters.pageSize)
    .offset((filters.page - 1) * filters.pageSize);
  const counts = await companyPeopleCounts(db, workspaceId, rows.map((row) => row.id));
  const openRoles = await jobRoleCounts(db, workspaceId, rows.map((row) => row.id));
  return {
    companies: rows.map((row) => {
      const people = counts.get(row.id)!;
      return {
        ...row,
        /** Job roles the latest scans saw as open (Latest Job Roles). */
        openRoles: openRoles.get(row.id) ?? 0,
        verifiedEmployees: people.verified,
        discoveryCandidates: people.candidates,
        // ENR-01 response shape, kept for existing consumers.
        _count: { employees: people.verified + people.candidates },
      };
    }),
    total: Number(totals?.total ?? 0),
    page: filters.page,
    pageSize: filters.pageSize,
  };
}

async function loadCompany(db: Db, workspaceId: string, companyId: string) {
  const [company] = await db
    .select()
    .from(companies)
    .where(and(eq(companies.id, companyId), eq(companies.workspaceId, workspaceId), isNull(companies.deletedAt)))
    .limit(1);
  return company ?? null;
}

function associatedMemberCount(capture: Json): number | null {
  if (typeof capture.employeesOnLi === "number") return capture.employeesOnLi;
  const stats = capture.peopleStats as { totalEmployeesText?: unknown } | undefined;
  const match = typeof stats?.totalEmployeesText === "string" ? stats.totalEmployeesText.match(/([\d,]+)\s+associated members/i) : null;
  return match ? Number(match[1]!.replace(/,/g, "")) || null : null;
}

export async function getCompany(db: Db, workspaceId: string, companyId: string) {
  const company = await loadCompany(db, workspaceId, companyId);
  if (!company) return null;
  const [rows, [snapshot], changes, identityKeys, counts] = await Promise.all([
    evidenceRows(db, workspaceId, "company", companyId),
    db
      .select({ rawData: enrichmentSnapshots.rawData, capturedAt: enrichmentSnapshots.capturedAt })
      .from(enrichmentSnapshots)
      .where(
        and(eq(enrichmentSnapshots.workspaceId, workspaceId), eq(enrichmentSnapshots.entityType, "company"), eq(enrichmentSnapshots.entityId, companyId))
      )
      .orderBy(desc(enrichmentSnapshots.capturedAt))
      .limit(1),
    db
      .select()
      .from(enrichmentChangeEvents)
      .where(
        and(
          eq(enrichmentChangeEvents.workspaceId, workspaceId),
          eq(enrichmentChangeEvents.entityType, "company"),
          eq(enrichmentChangeEvents.entityId, companyId)
        )
      )
      .orderBy(desc(enrichmentChangeEvents.detectedAt))
      .limit(50),
    db
      .select({ key: enrichmentIdentities.canonicalKey })
      .from(enrichmentIdentities)
      .where(
        and(eq(enrichmentIdentities.workspaceId, workspaceId), eq(enrichmentIdentities.entityType, "company"), eq(enrichmentIdentities.entityId, companyId))
      ),
    companyPeopleCounts(db, workspaceId, [companyId]),
  ]);
  const capture = (snapshot?.rawData ?? {}) as Json;
  const facts = currentFacts(rows);
  const publicKey = identityKeys.map((identity) => identity.key).find((key) => key.startsWith("company:"));
  return {
    ...company,
    linkedinUrl: publicKey ? `https://www.linkedin.com/company/${publicKey.slice("company:".length)}/` : null,
    identityKeys: identityKeys.map((identity) => identity.key),
    capture: {
      capturedAt: snapshot?.capturedAt.toISOString() ?? null,
      sourceUrl: text(capture.sourceUrl),
      tagline: text(capture.tagline),
      overview: text(capture.overview),
      website: text(capture.website),
      size: text(capture.size),
      headquarter: text(capture.headquarter),
      // The country the page gave, else the headquarters' country; null (never a guess) when neither tells.
      ...(() => {
        const resolved = resolveCompanyCountry({ captured: capture.locationCountry, capturedSource: capture.locationCountrySource, headquarter: capture.headquarter });
        return { country: resolved.country, countrySource: resolved.source };
      })(),
      foundedAt: text(capture.foundedAt),
      specialties: Array.isArray(capture.specialties) ? capture.specialties : [],
      followers: typeof capture.followers === "number" ? capture.followers : null,
      openJobs: Array.isArray(capture.openJobs) ? capture.openJobs.length : 0,
      sections: Object.keys((capture.sectionCaptures as Json | undefined) ?? {}),
    },
    people: {
      /** The member count LinkedIn displayed; not a count of obtainable records. */
      visibleAssociatedMembers: associatedMemberCount(capture),
      verifiedEmployees: counts.get(companyId)!.verified,
      discoveryCandidates: counts.get(companyId)!.candidates,
    },
    facts,
    /** What the capture's verification scan concluded for this company (people, jobs, About details). */
    verification: (capture.verification as Json | undefined) ?? null,
    evidence: rows.slice(0, 100).map((evidence) => toFact(evidence)),
    changes: changes.map(toChange),
    freshness: { capturedAt: snapshot?.capturedAt.toISOString() ?? null, stale: facts.length > 0 && facts.every((fact) => fact.stale) },
  };
}

export interface CompanyPeopleFilters extends Omit<PeopleFilters, "state" | "companyId"> {
  group: "verified" | "candidates";
}

/**
 * People at a company, in two groups that never mix: employees verified from their own
 * profile, and candidates discovered on search or people cards.
 */
export async function listCompanyPeople(db: Db, workspaceId: string, companyId: string, filters: CompanyPeopleFilters) {
  if (!(await loadCompany(db, workspaceId, companyId))) return null;
  const shared = personFilters(filters);
  const offset = (filters.page - 1) * filters.pageSize;

  if (filters.group === "verified") {
    const where = and(eq(prospectActivations.workspaceId, workspaceId), eq(contacts.companyId, companyId), VERIFIED_SQL, ...shared);
    const [totals] = await peopleFrom(db.select({ total: count() })).where(where);
    const rows = await peopleFrom(db.select(personColumns))
      .where(where)
      .orderBy(snap("fullName"), prospectActivations.prospectId)
      .limit(filters.pageSize)
      .offset(offset);
    return {
      group: filters.group,
      people: (rows as Parameters<typeof toPersonSummary>[0][]).map((row) => ({ ...toPersonSummary(row), discoverySource: null, discoveredAt: null })),
      total: Number((totals as { total: number } | undefined)?.total ?? 0),
      page: filters.page,
      pageSize: filters.pageSize,
    };
  }

  const from = <T extends { from: (table: typeof companyPersonDiscoveries) => any }>(query: T) =>
    query
      .from(companyPersonDiscoveries)
      .innerJoin(contacts, and(eq(contacts.id, companyPersonDiscoveries.contactId), isNull(contacts.deletedAt)))
      .innerJoin(
        prospectActivations,
        and(eq(prospectActivations.workspaceId, contacts.workspaceId), eq(prospectActivations.prospectId, contacts.sourceProspectId))
      )
      .leftJoin(companies, and(eq(companies.id, contacts.companyId), isNull(companies.deletedAt)));
  const where = and(
    eq(companyPersonDiscoveries.workspaceId, workspaceId),
    eq(companyPersonDiscoveries.companyId, companyId),
    sql`not (${contacts.employmentStatus} = 'verified_employment' and ${contacts.companyId} = ${companyPersonDiscoveries.companyId})`,
    ...shared
  );
  const [totals] = await from(db.select({ total: count() })).where(where);
  const rows = await from(
    db.select({ ...personColumns, discoverySource: companyPersonDiscoveries.source, discoveredAt: companyPersonDiscoveries.capturedAt })
  )
    .where(where)
    .orderBy(snap("fullName"), prospectActivations.prospectId)
    .limit(filters.pageSize)
    .offset(offset);
  return {
    group: filters.group,
    people: (rows as (Parameters<typeof toPersonSummary>[0] & { discoverySource: string; discoveredAt: Date })[]).map((row) => ({
      ...toPersonSummary(row),
      // Listed under this company as a candidate, whatever employer the contact record holds.
      employmentState: "candidate" as const,
      discoverySource: row.discoverySource,
      discoveredAt: row.discoveredAt.toISOString(),
    })),
    total: Number((totals as { total: number } | undefined)?.total ?? 0),
    page: filters.page,
    pageSize: filters.pageSize,
  };
}

// ── Job changes ───────────────────────────────────────────────────────────────

type Role = { company: string | null; title: string | null };

function roleOf(value: unknown): Role {
  const roles = Array.isArray(value) ? (value as Json[]) : [];
  const role = roles.find((entry) => text(entry?.name)) ?? roles[0];
  return { company: cleanCompanyName(text(role?.name)) ?? null, title: text(role?.title) };
}

export type JobChangeKind = "new_company" | "new_role" | "left_company" | "no_change";

const sameTitle = (a: string | null, b: string | null) => (a ?? "").replace(/\s+/g, " ").trim().toLowerCase() === (b ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * What kind of move a change is. "no_change": both sides name the same company and title, or
 * nothing shows the person left. `currentCompanies` are the employers the latest capture lists as
 * current: a person is said to have left only when that capture names current employers and the
 * old company is not among them. A capture that read no current role is not evidence of leaving.
 */
export function classifyJobChange(from: Role, to: Role, currentCompanies: (string | null)[] = []): JobChangeKind {
  const before = normalizedCompanyName(from.company ?? undefined);
  const after = normalizedCompanyName(to.company ?? undefined);
  if (after && before && after === before) return to.title && from.title && !sameTitle(from.title, to.title) ? "new_role" : "no_change";
  if (after) return "new_company";
  if (!before) return "no_change";
  const current = currentCompanies.map((name) => normalizedCompanyName(name ?? undefined)).filter(Boolean);
  return current.length && !current.includes(before) ? "left_company" : "no_change";
}

/** Employers the latest capture lists as current. */
function currentCompanyNames(snapshot: Json): string[] {
  const roles = Array.isArray(snapshot.currentCompanies) ? (snapshot.currentCompanies as Json[]) : [];
  return roles.map((role) => cleanCompanyName(text(role?.name) ?? undefined)).filter((name): name is string => Boolean(name));
}

const roleText = (role: Role) => (role.title && role.company ? `${role.title} at ${role.company}` : role.company ?? role.title ?? "");

/** One plain sentence about a change, for the Job changes list. */
export function jobChangeSummary(name: string | null, kind: JobChangeKind, from: Role, to: Role): string {
  const who = name ?? "This person";
  if (kind === "new_role") return `${who} has a new role at ${to.company}: ${from.title} → ${to.title}.`;
  if (kind === "left_company") return `${who} no longer lists ${from.company} as a current employer.`;
  if (kind === "new_company") {
    const joined = `${who} joined ${to.company}${to.title ? ` as ${to.title}` : ""}`;
    return from.company ? `${joined}, after ${roleText(from)}.` : `${joined}. The previous employer was not captured.`;
  }
  return `${who}'s current role did not change.`;
}

/** Start of the current role at the new company, as LinkedIn shows it ("Mar 2026"), when captured. */
function roleStartText(snapshot: Json, company: string | null): string | null {
  const roles = Array.isArray(snapshot.currentCompanies) ? (snapshot.currentCompanies as Json[]) : [];
  const target = normalizedCompanyName(company ?? undefined);
  const role = roles.find((entry) => normalizedCompanyName(text(entry?.name) ?? undefined) === target) ?? (target ? undefined : roles[0]);
  const dates = text(role?.dates);
  return dates ? (dates.split(/\s*[-–]\s*/)[0]?.trim() || null) : null;
}

/**
 * The company a person left, when the change event itself does not name it. Looks through
 * captures newest first: a past role, or an earlier current role, at a company other than
 * the new one. Captures taken after the change only count for their past roles.
 */
export function previousRoleFromCaptures(
  captures: { rawData: unknown; capturedAt: Date }[],
  newCompany: string | null,
  detectedAt: Date
): Role | null {
  const target = normalizedCompanyName(newCompany ?? undefined);
  const other = (value: unknown): Role | null => {
    const roles = Array.isArray(value) ? (value as Json[]) : [];
    const role = roles.find((entry) => {
      const name = text(entry?.name);
      return name && normalizedCompanyName(name) !== target;
    });
    return role ? { company: text(role.name), title: text(role.title) } : null;
  };
  const sorted = [...captures].sort((a, b) => b.capturedAt.getTime() - a.capturedAt.getTime());
  for (const capture of sorted) {
    const data = (capture.rawData ?? {}) as Json;
    const found = other(data.previousCompanies) ?? (capture.capturedAt < detectedAt ? other(data.currentCompanies) : null);
    if (found) return found;
  }
  return null;
}

export async function listJobChanges(
  db: Db,
  workspaceId: string,
  filters: { status: "pending" | "reviewed" | "all"; page: number; pageSize: number },
  attempt = 0
): Promise<{
  jobChanges: Array<Record<string, unknown>>;
  total: number;
  page: number;
  pageSize: number;
  counts: { pending: number; reviewed: number; lastSevenDays: number };
}> {
  const where = and(
    eq(enrichmentChangeEvents.workspaceId, workspaceId),
    eq(enrichmentChangeEvents.isJobChange, true),
    ...(filters.status === "pending" ? [isNull(enrichmentChangeEvents.reviewedAt)] : []),
    ...(filters.status === "reviewed" ? [isNotNull(enrichmentChangeEvents.reviewedAt)] : [])
  );
  // One capture can write several rows for a person, all with the same timestamp: they are one job change. They are
  // merged here, before paging, so every page is full and nothing is skipped.
  const merged = db
    .selectDistinctOn([enrichmentChangeEvents.detectedAt, enrichmentChangeEvents.entityId], {
      id: enrichmentChangeEvents.id,
      detectedAt: enrichmentChangeEvents.detectedAt,
      entityId: enrichmentChangeEvents.entityId,
    })
    .from(enrichmentChangeEvents)
    .where(where)
    // Of one capture's rows, the employer change is the one shown. The order starts as the page's does (newest first).
    .orderBy(
      desc(enrichmentChangeEvents.detectedAt),
      enrichmentChangeEvents.entityId,
      sql`${enrichmentChangeEvents.field} = 'currentCompanies' desc`,
      enrichmentChangeEvents.id
    )
    .as("merged");
  const rows = await db
    .select({ change: enrichmentChangeEvents, snapshot: prospectActivations.snapshot })
    .from(merged)
    .innerJoin(enrichmentChangeEvents, eq(enrichmentChangeEvents.id, merged.id))
    .leftJoin(
      prospectActivations,
      and(eq(prospectActivations.workspaceId, enrichmentChangeEvents.workspaceId), eq(prospectActivations.prospectId, enrichmentChangeEvents.entityId))
    )
    // The person settles ties, so a row cannot move between pages.
    .orderBy(desc(merged.detectedAt), merged.entityId)
    .limit(filters.pageSize)
    .offset((filters.page - 1) * filters.pageSize);
  // Rows whose change event does not name the old company are filled from capture history.
  const missingFrom = rows
    .filter(({ change }) => !roleOf(change.oldValue).company)
    .map(({ change }) => change.entityId);
  const history = missingFrom.length
    ? await db
        .select({ entityId: enrichmentSnapshots.entityId, rawData: enrichmentSnapshots.rawData, capturedAt: enrichmentSnapshots.capturedAt })
        .from(enrichmentSnapshots)
        .where(
          and(
            eq(enrichmentSnapshots.workspaceId, workspaceId),
            eq(enrichmentSnapshots.entityType, "person"),
            inArray(enrichmentSnapshots.entityId, [...new Set(missingFrom)])
          )
        )
    : [];
  const jobChanges = rows.map(({ change, snapshot }) => {
    const person = (snapshot ?? {}) as Json;
    const recorded = roleOf(change.newValue);
    // A change that did not record the new role (Experience had not loaded) shows the latest
    // capture's current role instead of "Not captured".
    const latest = roleOf(person.currentCompanies);
    const to = recorded.company ? recorded : latest.company ? latest : recorded;
    // Older records can lack the earlier employer; the profile's latest past role names it.
    const from = (() => {
      const before = roleOf(change.oldValue);
      if (before.company) return before;
      const captures = [
        { rawData: { previousCompanies: person.previousCompanies }, capturedAt: change.detectedAt },
        ...history.filter((row) => row.entityId === change.entityId),
      ];
      const found = previousRoleFromCaptures(captures, to.company, change.detectedAt);
      return found ? { company: cleanCompanyName(found.company ?? undefined) ?? null, title: found.title } : before;
    })();
    const fullName = text(person.fullName);
    const kind = classifyJobChange(from, to, currentCompanyNames(person));
    return {
      ...toChange(change),
      prospectId: change.entityId,
      fullName,
      headline: text(person.headline),
      sourceUrl: text(person.sourceUrl) ?? text(person.linkedinUrl),
      from,
      to,
      kind,
      summary: jobChangeSummary(fullName, kind, from, to),
      startedAt: roleStartText(person, to.company),
      // "capture_comparison": two captures differ; "work_history": one capture shows a recent move.
      detectedBy: change.field === "workHistory" ? ("work_history" as const) : ("capture_comparison" as const),
      requiresReview: !change.reviewedAt,
      // A detected change is surfaced for a person to review. It starts no outreach.
      automation: "none" as const,
    };
  });
  // Changes recorded before company names were cleaned ("Uber" → "Uber + 1 more") are not moves.
  // They stop being job changes for good, and the page is read again without them.
  const noise = jobChanges.filter((change) => change.kind === "no_change").map((change) => change.id as string);
  if (noise.length && attempt < 3) {
    await db
      .update(enrichmentChangeEvents)
      .set({ isJobChange: false })
      .where(and(eq(enrichmentChangeEvents.workspaceId, workspaceId), inArray(enrichmentChangeEvents.id, noise)));
    return listJobChanges(db, workspaceId, filters, attempt + 1);
  }
  const counts = await countJobChanges(db, workspaceId);
  return {
    jobChanges: jobChanges.filter((change) => change.kind !== "no_change"),
    total: counts[filters.status],
    page: filters.page,
    pageSize: filters.pageSize,
    counts: { pending: counts.pending, reviewed: counts.reviewed, lastSevenDays: counts.lastSevenDays },
  };
}

/** Job changes as the list shows them: the rows one capture wrote for a person count once. */
async function countJobChanges(db: Db, workspaceId: string) {
  const captures = db
    .select({
      detectedAt: enrichmentChangeEvents.detectedAt,
      pending: sql<boolean>`bool_or(${enrichmentChangeEvents.reviewedAt} is null)`.as("pending"),
      reviewed: sql<boolean>`bool_or(${enrichmentChangeEvents.reviewedAt} is not null)`.as("reviewed"),
    })
    .from(enrichmentChangeEvents)
    .where(and(eq(enrichmentChangeEvents.workspaceId, workspaceId), eq(enrichmentChangeEvents.isJobChange, true)))
    .groupBy(enrichmentChangeEvents.entityId, enrichmentChangeEvents.detectedAt)
    .as("captures");
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const [row] = await db
    .select({
      all: sql<number>`count(*)::int`,
      pending: sql<number>`count(*) filter (where ${captures.pending})::int`,
      reviewed: sql<number>`count(*) filter (where ${captures.reviewed})::int`,
      lastSevenDays: sql<number>`count(*) filter (where ${gte(captures.detectedAt, weekAgo)})::int`,
    })
    .from(captures);
  return {
    all: Number(row?.all ?? 0),
    pending: Number(row?.pending ?? 0),
    reviewed: Number(row?.reviewed ?? 0),
    lastSevenDays: Number(row?.lastSevenDays ?? 0),
  };
}

/**
 * Marks a job change as looked at. A job change is everything one capture wrote for a person (see listJobChanges), so
 * all of those rows are marked together; any of their ids will do. Rows already reviewed keep who reviewed them.
 */
export async function reviewJobChange(db: Db, actor: CaptureActor, changeId: string) {
  const asked = alias(enrichmentChangeEvents, "asked");
  await db
    .update(enrichmentChangeEvents)
    .set({ reviewedAt: new Date(), reviewedBy: actor.userId })
    .where(
      and(
        eq(enrichmentChangeEvents.workspaceId, actor.workspaceId),
        eq(enrichmentChangeEvents.isJobChange, true),
        isNull(enrichmentChangeEvents.reviewedAt),
        // Compared in the database, which keeps the timestamp's microseconds.
        exists(
          db
            .select({ id: asked.id })
            .from(asked)
            .where(
              and(
                eq(asked.id, changeId),
                eq(asked.workspaceId, actor.workspaceId),
                eq(asked.isJobChange, true),
                eq(asked.entityId, enrichmentChangeEvents.entityId),
                eq(asked.detectedAt, enrichmentChangeEvents.detectedAt)
              )
            )
        )
      )
    );
  const [change] = await db
    .select()
    .from(enrichmentChangeEvents)
    .where(and(eq(enrichmentChangeEvents.id, changeId), eq(enrichmentChangeEvents.workspaceId, actor.workspaceId), eq(enrichmentChangeEvents.isJobChange, true)))
    .limit(1);
  return change ? toChange(change) : null;
}

// ── Overview ──────────────────────────────────────────────────────────────────

export async function getOverview(db: Db, workspaceId: string) {
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const [[people], [companyTotals], jobChanges, [runs]] = await Promise.all([
    peopleFrom(
      db.select({
        total: count(),
        verified: sql<number>`count(*) filter (where ${VERIFIED_SQL})::int`,
        publicProfiles: sql<number>`count(*) filter (where ${PUBLIC_URL_SQL})::int`,
        salesLeads: sql<number>`count(*) filter (where ${snap("salesNavigatorLeadUrl")} is not null and not coalesce(${PUBLIC_URL_SQL}, false))::int`,
      })
    ).where(eq(prospectActivations.workspaceId, workspaceId)),
    db.select({ total: count() }).from(companies).where(and(eq(companies.workspaceId, workspaceId), isNull(companies.deletedAt))),
    countJobChanges(db, workspaceId),
    db
      .select({
        total: count(),
        leads: sql<number>`coalesce(sum(${enrichmentCaptureRuns.leadsReceived} - ${enrichmentCaptureRuns.leadsRejected}), 0)::int`,
      })
      .from(enrichmentCaptureRuns)
      .where(and(eq(enrichmentCaptureRuns.workspaceId, workspaceId), gte(enrichmentCaptureRuns.startedAt, weekAgo))),
  ]);
  const totals = people as { total: number; verified: number; publicProfiles: number; salesLeads: number } | undefined;
  const total = Number(totals?.total ?? 0);
  const verified = Number(totals?.verified ?? 0);
  return {
    people: {
      total,
      verifiedEmployment: verified,
      discoveryCandidates: total - verified,
      publicProfiles: Number(totals?.publicProfiles ?? 0),
      salesNavigatorOnly: Number(totals?.salesLeads ?? 0),
    },
    companies: { total: Number(companyTotals?.total ?? 0) },
    jobChanges: { pendingReview: jobChanges.pending },
    captures: { runsLast7Days: Number(runs?.total ?? 0), leadsLast7Days: Number(runs?.leads ?? 0) },
  };
}

const INSIGHT_WEEKS = 8;
const INSIGHT_TOP = 6;

/** The charts on the LinkedIn overview: who was captured, where they work, and who moved. */
export async function getOverviewInsights(db: Db, workspaceId: string) {
  const day = new Date();
  // Weeks start on Monday, in UTC, as date_trunc('week') has them.
  const monday = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - ((day.getUTCDay() + 6) % 7)));
  const since = new Date(monday.getTime() - (INSIGHT_WEEKS - 1) * 7 * 86_400_000);
  const companyName = sql<string>`coalesce(${companies.name}, ${snap("companyName")})`;
  const week = sql<string>`to_char(date_trunc('week', ${enrichmentCaptureRuns.startedAt} at time zone 'UTC'), 'YYYY-MM-DD')`;
  const [topCompanies, captures, changes] = await Promise.all([
    peopleFrom(
      db.select({
        // Grouped by position: drizzle binds the key again in each copy of the expression.
        name: companyName,
        people: count(),
        verified: sql<number>`count(*) filter (where ${VERIFIED_SQL})::int`,
      })
    )
      .where(and(eq(prospectActivations.workspaceId, workspaceId), sql`nullif(trim(${companyName}), '') is not null`))
      .groupBy(sql`1`)
      .orderBy(sql`2 desc, 1`)
      .limit(INSIGHT_TOP),
    db
      .select({
        week,
        captured: sql<number>`coalesce(sum(${enrichmentCaptureRuns.leadsReceived} - ${enrichmentCaptureRuns.leadsRejected}), 0)::int`,
        rejected: sql<number>`coalesce(sum(${enrichmentCaptureRuns.leadsRejected}), 0)::int`,
      })
      .from(enrichmentCaptureRuns)
      .where(and(eq(enrichmentCaptureRuns.workspaceId, workspaceId), gte(enrichmentCaptureRuns.startedAt, since)))
      .groupBy(sql`1`),
    db
      .select({
        person: enrichmentChangeEvents.entityId,
        oldValue: enrichmentChangeEvents.oldValue,
        newValue: enrichmentChangeEvents.newValue,
      })
      .from(enrichmentChangeEvents)
      .where(
        and(
          eq(enrichmentChangeEvents.workspaceId, workspaceId),
          eq(enrichmentChangeEvents.isJobChange, true),
          gte(enrichmentChangeEvents.detectedAt, new Date(Date.now() - 180 * 86_400_000))
        )
      )
      .orderBy(desc(enrichmentChangeEvents.detectedAt))
      .limit(500),
  ]);
  const captureByWeek = new Map(captures.map((row) => [row.week, row]));
  const weeks = Array.from({ length: INSIGHT_WEEKS }, (_, i) => new Date(since.getTime() + i * 7 * 86_400_000).toISOString().slice(0, 10));
  // One person's move is counted once, however many rows or captures recorded it.
  const moves = new Map<string, { from: string; to: string; people: Set<string> }>();
  for (const change of changes) {
    const from = roleOf(change.oldValue).company;
    const to = roleOf(change.newValue).company;
    if (!from || !to || normalizedCompanyName(from) === normalizedCompanyName(to)) continue;
    const key = `${normalizedCompanyName(from)}>${normalizedCompanyName(to)}`;
    const move = moves.get(key) ?? { from, to, people: new Set<string>() };
    move.people.add(change.person);
    moves.set(key, move);
  }
  return {
    topCompanies: (topCompanies as Array<{ name: string; people: number; verified: number }>).map((row) => ({
      name: row.name,
      people: Number(row.people),
      verified: Number(row.verified),
    })),
    capturesByWeek: weeks.map((start) => ({
      week: start,
      captured: Number(captureByWeek.get(start)?.captured ?? 0),
      rejected: Number(captureByWeek.get(start)?.rejected ?? 0),
    })),
    jobMoves: [...moves.values()]
      .map((move) => ({ ...move, people: move.people.size }))
      .sort((a, b) => b.people - a.people || a.to.localeCompare(b.to)).slice(0, INSIGHT_TOP),
  };
}

// ── ProspectEvidence / AccountEvidence (stable read contract for sequence drafting) ───────────

export async function getProspectEvidence(db: Db, workspaceId: string, prospectId: string) {
  const [row] = await peopleFrom(db.select(personColumns))
    .where(and(eq(prospectActivations.workspaceId, workspaceId), eq(prospectActivations.prospectId, prospectId)))
    .limit(1);
  if (!row) return null;
  const person = toPersonSummary(row as Parameters<typeof toPersonSummary>[0]);
  const facts = currentFacts(await evidenceRows(db, workspaceId, "prospect", prospectId));
  const employmentFact = facts.find((fact) => fact.attribute === "employment");
  const employment = employmentFact?.value as { companyId?: string | null; companyName?: string | null; title?: string | null } | undefined;
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    kind: "ProspectEvidence" as const,
    workspaceId,
    prospectId,
    contactId: person.contactId,
    identity: {
      state: person.identity,
      linkedinUrl: person.linkedinUrl,
      salesNavigatorLeadUrl: person.salesNavigatorLeadUrl,
    },
    employment: employmentFact
      ? {
          state: employmentFact.state,
          companyId: employment?.companyId ?? null,
          companyName: employment?.companyName ?? null,
          title: employment?.title ?? null,
          sourceUrl: employmentFact.sourceUrl,
          observedAt: employmentFact.observedAt,
          confidence: employmentFact.confidence,
          usableForClaims: employmentFact.usableForClaims,
        }
      : null,
    facts,
    generatedAt: new Date().toISOString(),
  };
}

export async function getAccountEvidence(db: Db, workspaceId: string, companyId: string) {
  const company = await getCompany(db, workspaceId, companyId);
  if (!company) return null;
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    kind: "AccountEvidence" as const,
    workspaceId,
    companyId,
    name: company.name,
    domain: company.domain,
    linkedinUrl: company.linkedinUrl,
    people: company.people,
    facts: company.facts,
    generatedAt: new Date().toISOString(),
  };
}

// ── Delete ────────────────────────────────────────────────────────────────────

async function removeFromLists(tx: Tx, workspaceId: string, prospectIds: string[]) {
  if (!prospectIds.length) return;
  const workspaceLists = await tx.select({ id: lists.id }).from(lists).where(eq(lists.workspaceId, workspaceId));
  if (!workspaceLists.length) return;
  await tx
    .delete(listMembers)
    .where(and(inArray(listMembers.listId, workspaceLists.map((list) => list.id)), inArray(listMembers.prospectId, prospectIds)));
}

export interface DeleteResult {
  deletedId: string;
  evidenceRemoved: number;
  /** False when the CRM contact existed before capture and was kept (unlinked from the capture). */
  contactRemoved: boolean;
  /** Rows of this person removed from Workbooks V2 workbooks. Only for a person. */
  workbookRowsRemoved?: number;
  /** Workbook imports under way that were ended so that they could not add the person back. Only for a person. */
  workbookImportsStopped?: number;
}

/**
 * Deletes a captured person and everything derived from the capture: identity keys, evidence,
 * snapshots, change history, discovery edges, jobs and list memberships. The CRM contact is
 * removed only when the capture created it; a contact that already existed keeps its CRM data.
 */
export async function deletePerson(db: Db, actor: CaptureActor, prospectId: string, storage: ImportStorage | null = null): Promise<DeleteResult | null> {
  const { workspaceId } = actor;
  const [held] = await db
    .select({ prospectId: prospectActivations.prospectId })
    .from(prospectActivations)
    .where(and(eq(prospectActivations.workspaceId, workspaceId), eq(prospectActivations.prospectId, prospectId)))
    .limit(1);
  if (!held) return null;
  // WB2-027: the person leaves every Workbooks V2 workbook too. Import files first; they can't join the transaction.
  const subject = await erasureSubject(db, workspaceId, { prospectId });
  const files = await eraseFromImportFiles(db, storage, workspaceId, subject);
  const scan = await scanImportsUnderWay(db, storage, workspaceId, subject);
  const changed = new Set<string>();
  let stopped: string[] = [];
  const result = await db.transaction(async (tx) => {
    const [activation] = await tx
      .select({ prospectId: prospectActivations.prospectId })
      .from(prospectActivations)
      .where(and(eq(prospectActivations.workspaceId, workspaceId), eq(prospectActivations.prospectId, prospectId)))
      .limit(1);
    if (!activation) return null;

    const [contact] = await tx
      .select()
      .from(contacts)
      .where(and(eq(contacts.workspaceId, workspaceId), eq(contacts.sourceProspectId, prospectId), isNull(contacts.deletedAt)))
      .limit(1);

    // Before anything is deleted: what the person is known by is read from these records, and workbooks are locked
    // before the rows of anything else.
    const eraser = { workspaceId, userId: actor.userId };
    const known = await erasureSubject(tx as unknown as Db, workspaceId, { prospectId });
    const erased = await eraseFromWorkbooks(tx as unknown as Db, eraser, known, changed);
    // Imports under way that could add the person back are ended in the same transaction (WB2-027).
    stopped = await stopImportsThatCouldRestore(tx as unknown as Db, storage, workspaceId, known, scan);
    await eraseFromApiRecords(tx as unknown as Db, workspaceId, known);
    let evidenceRemoved = await deleteCaptureEvidence(tx, workspaceId, "prospect", [prospectId]);
    let contactRemoved = false;
    if (contact) {
      const identities = await tx
        .delete(enrichmentIdentities)
        .where(
          and(eq(enrichmentIdentities.workspaceId, workspaceId), eq(enrichmentIdentities.entityType, "person"), eq(enrichmentIdentities.entityId, contact.id))
        )
        .returning({ key: enrichmentIdentities.canonicalKey });
      await tx
        .delete(companyPersonDiscoveries)
        .where(and(eq(companyPersonDiscoveries.workspaceId, workspaceId), eq(companyPersonDiscoveries.contactId, contact.id)));
      evidenceRemoved += await deleteCaptureEvidence(tx, workspaceId, "contact", [contact.id]);

      const captureCreated = identities.some((identity) => prospectIdForCanonicalKey(identity.key) === prospectId);
      if (captureCreated && !contact.email && !contact.phone && contact.lifecycleStage === "lead") {
        await tx
          .update(contacts)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(contacts.workspaceId, workspaceId), eq(contacts.id, contact.id)));
        contactRemoved = true;
      } else {
        await tx
          .update(contacts)
          .set({ sourceProspectId: null, updatedAt: new Date() })
          .where(and(eq(contacts.workspaceId, workspaceId), eq(contacts.id, contact.id)));
      }
    }

    await tx
      .delete(enrichmentChangeEvents)
      .where(
        and(eq(enrichmentChangeEvents.workspaceId, workspaceId), eq(enrichmentChangeEvents.entityType, "person"), eq(enrichmentChangeEvents.entityId, prospectId))
      );
    await tx
      .delete(enrichmentSnapshots)
      .where(and(eq(enrichmentSnapshots.workspaceId, workspaceId), eq(enrichmentSnapshots.entityType, "person"), eq(enrichmentSnapshots.entityId, prospectId)));
    await tx.delete(skoutEvents).where(and(eq(skoutEvents.workspaceId, workspaceId), eq(skoutEvents.aggregateId, prospectId)));
    await tx
      .delete(asyncJobs)
      .where(and(eq(asyncJobs.workspaceId, workspaceId), eq(asyncJobs.entityType, "prospect"), eq(asyncJobs.entityId, prospectId)));
    await tx.delete(enrichmentJobs).where(and(eq(enrichmentJobs.workspaceId, workspaceId), eq(enrichmentJobs.prospectId, prospectId)));
    await removeFromLists(tx, workspaceId, [prospectId]);
    await tx
      .delete(prospectActivations)
      .where(and(eq(prospectActivations.workspaceId, workspaceId), eq(prospectActivations.prospectId, prospectId)));

    await recordPrivilegedAction(tx, {
      workspaceId,
      actorId: actor.userId,
      action: "enrichment.delete",
      entityType: "person",
      entityId: contact?.id ?? actor.workspaceId,
      beforeState: { prospectId, contactId: contact?.id ?? null },
      afterState: { deleted: true, evidenceRemoved, contactRemoved, workbookImportsStopped: stopped.length },
    });
    if (erased.rowsRemoved || erased.cellsCleared || files.reportsCleaned || files.previewsCancelled || stopped.length) {
      await auditErasure(tx as unknown as Db, eraser, { type: "person", id: contact?.id ?? workspaceId }, { ...erased, ...files, importsStopped: stopped.length });
    }
    return { deletedId: prospectId, evidenceRemoved, contactRemoved, workbookRowsRemoved: erased.rowsRemoved, workbookImportsStopped: stopped.length };
  });
  // The stopped imports' reports are written and their stored files removed.
  if (result && storage) for (const importId of stopped) await housekeepImport(db, storage, importId);
  // Exports that were reading or finishing while the person was being deleted (SEC-8).
  await eraseFromExportsAfter(db, storage, workspaceId, subject, changed);
  return result;
}

/**
 * Deletes a company with its capture-derived data. People stay as records; their link to this
 * company (employer and candidate edges) is removed.
 */
export async function deleteCompany(db: Db, actor: CaptureActor, companyId: string): Promise<DeleteResult | null> {
  const { workspaceId } = actor;
  return db.transaction(async (tx) => {
    const [company] = await tx
      .select({ id: companies.id, name: companies.name })
      .from(companies)
      .where(and(eq(companies.id, companyId), eq(companies.workspaceId, workspaceId), isNull(companies.deletedAt)))
      .limit(1);
    if (!company) return null;

    const evidenceRemoved = await deleteCaptureEvidence(tx, workspaceId, "company", [companyId]);
    await tx
      .delete(enrichmentIdentities)
      .where(and(eq(enrichmentIdentities.workspaceId, workspaceId), eq(enrichmentIdentities.entityType, "company"), eq(enrichmentIdentities.entityId, companyId)));
    await tx
      .delete(enrichmentChangeEvents)
      .where(
        and(eq(enrichmentChangeEvents.workspaceId, workspaceId), eq(enrichmentChangeEvents.entityType, "company"), eq(enrichmentChangeEvents.entityId, companyId))
      );
    await tx
      .delete(enrichmentSnapshots)
      .where(and(eq(enrichmentSnapshots.workspaceId, workspaceId), eq(enrichmentSnapshots.entityType, "company"), eq(enrichmentSnapshots.entityId, companyId)));
    await tx
      .delete(companyPersonDiscoveries)
      .where(and(eq(companyPersonDiscoveries.workspaceId, workspaceId), eq(companyPersonDiscoveries.companyId, companyId)));
    await tx.delete(skoutEvents).where(and(eq(skoutEvents.workspaceId, workspaceId), eq(skoutEvents.aggregateId, companyId)));
    await tx
      .delete(asyncJobs)
      .where(and(eq(asyncJobs.workspaceId, workspaceId), eq(asyncJobs.entityType, "company"), eq(asyncJobs.entityId, companyId)));
    // Provider jobs for the company go with it, and their attempts (raw responses) cascade.
    await tx
      .delete(enrichmentJobs)
      .where(and(eq(enrichmentJobs.workspaceId, workspaceId), eq(enrichmentJobs.targetType, "company"), eq(enrichmentJobs.prospectId, companyId)));
    // Nobody stays "verified" at a company that no longer exists.
    await tx
      .update(contacts)
      .set({ companyId: null, employmentStatus: "discovery_candidate", updatedAt: new Date() })
      .where(and(eq(contacts.workspaceId, workspaceId), eq(contacts.companyId, companyId)));
    await recordPrivilegedAction(tx, {
      workspaceId,
      actorId: actor.userId,
      action: "enrichment.delete",
      entityType: "company",
      entityId: companyId,
      beforeState: { companyId, name: company.name },
      afterState: { deleted: true, evidenceRemoved },
    });
    await tx.delete(companies).where(and(eq(companies.id, companyId), eq(companies.workspaceId, workspaceId)));
    return { deletedId: companyId, evidenceRemoved, contactRemoved: false };
  });
}

// ── CSV ───────────────────────────────────────────────────────────────────────

function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value);
  // A leading =, +, - or @ would be run as a formula by a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function toCsv(rows: Array<Record<string, unknown>>, columns: string[]): string {
  return [columns.map(csvCell).join(","), ...rows.map((row) => columns.map((column) => csvCell(row[column])).join(","))].join("\r\n");
}

export const PEOPLE_CSV_COLUMNS = [
  "prospectId",
  "fullName",
  "headline",
  "title",
  "companyName",
  "location",
  "employmentState",
  "identity",
  "linkedinUrl",
  "salesNavigatorLeadUrl",
  "captureSource",
  "sourceUrl",
  "capturedAt",
];

/** Every person matching the filters, up to `limit`, for CSV export. */
export async function exportPeopleRows(db: Db, workspaceId: string, filters: Omit<PeopleFilters, "page" | "pageSize">, limit = 5_000) {
  return (await listPeople(db, workspaceId, { ...filters, page: 1, pageSize: limit })).people;
}

export async function exportCompanyPeopleRows(db: Db, workspaceId: string, companyId: string) {
  const groups = await Promise.all(
    (["verified", "candidates"] as const).map((group) => listCompanyPeople(db, workspaceId, companyId, { group, page: 1, pageSize: 5_000 }))
  );
  if (groups.some((group) => group === null)) return null;
  return groups.flatMap((group) => group!.people.map((person) => ({ ...person, group: group!.group })));
}

export { CaptureError };