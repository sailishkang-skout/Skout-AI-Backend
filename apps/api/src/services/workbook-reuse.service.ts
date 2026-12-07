import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import type { ColumnInputs, CompanyData } from "@skout/pal";
import { linkedinKey } from "./workbook-suppression.service.js";
import { REUSE_DAYS, getReusableContacts, type ReusableValue } from "./enrichment/contact-data.service.js";
import type { EnrichmentOperation } from "./workbook-v2-column-config.js";

/**
 * Values Skout already holds, copied into a cell for free (WB2-046; Workbooks PRD WF-9, BILL-1): found or verified
 * within 30 days, for the same person, in the same workspace. Nothing here calls a provider or charges anything.
 *
 * Sources: the contact data behind "From your Skout data" (email, phone), stored email verdicts, stored company results,
 * and cells any of the workspace's workbooks paid for. Nothing stores a dated LinkedIn profile or company domain, so
 * those come only from earlier workbook cells.
 *
 * A row linked to a Skout prospect is matched by that prospect. A row that is not (typed, pasted or imported from a file)
 * is matched to earlier cells that asked about the same person: the same LinkedIn profile, or the same full name at the
 * same company domain. Verdicts and company values are matched by the question asked, whoever asked it.
 */
const { prospectActivations, emailVerifications, enrichmentResults, workbooks, workbookRows, workbookColumns, workbookCells } = schema;
const DAY_MS = 86_400_000;

export interface ReuseRow {
  rowId: number;
  /** Null for a row not linked to a Skout prospect. */
  prospectId: string | null;
  inputs: ColumnInputs;
}

export interface Reused {
  value: unknown;
  verification: string | null;
  /** SERVER ONLY: stored with the cell. */
  provenance: Record<string, unknown>;
}

export interface ReuseRule {
  mustBeValid?: boolean;
  acceptCatchAll?: boolean;
  phoneTypes?: string[];
  fields?: string[];
}

const same = (a: unknown, b: unknown) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
const nameKey = (v: string) => v.trim().toLowerCase().replace(/\s+/g, " ");
const domainOf = (value: string) => value.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/?#].*$/, "");

/**
 * Whether the row still describes the person the prospect is. A row whose name, company or profile was edited to be
 * someone else gets nothing of the prospect's.
 */
function samePerson(inputs: ColumnInputs, snapshot: Record<string, unknown>): boolean {
  const conflicts = (mine: string | undefined, theirs: unknown, key: (v: string) => string) => Boolean(mine && typeof theirs === "string" && theirs && key(mine) !== key(theirs));
  return !(
    conflicts(inputs.linkedinUrl, snapshot.linkedinUrl, (v) => linkedinKey(v) ?? v.trim().toLowerCase()) ||
    conflicts(inputs.companyDomain, snapshot.companyDomain, domainOf) ||
    conflicts(inputs.companyName, snapshot.companyName, (v) => v.trim().toLowerCase().replace(/\s+/g, " ")) ||
    conflicts(inputs.fullName, snapshot.fullName, (v) => v.trim().toLowerCase().replace(/\s+/g, " "))
  );
}

/**
 * Who a row's inputs describe, for a row with no prospect: its LinkedIn profile, else its full name at its company
 * domain. Null when they say too little to tell one person from another.
 */
export function personKey(inputs: ColumnInputs | undefined): string | null {
  const profile = inputs?.linkedinUrl ? linkedinKey(inputs.linkedinUrl) : null;
  if (profile) return `li:${profile}`;
  if (inputs?.fullName?.trim() && inputs.companyDomain?.trim()) return `nd:${nameKey(inputs.fullName)}@${domainOf(inputs.companyDomain)}`;
  return null;
}

/** Operations whose value belongs to a person, so an unlinked row needs to be the same person to reuse it. */
const ABOUT_A_PERSON: ReadonlySet<EnrichmentOperation> = new Set(["find_email", "find_phone", "linkedin_profile"]);

/** Whether a stored email is good enough for the column's rule. */
const emailPasses = (verification: string, rule: ReuseRule) =>
  (rule.mustBeValid ?? true) ? verification === "valid" || (verification === "catch_all" && Boolean(rule.acceptCatchAll)) : verification !== "invalid";

const fromStored = (stored: ReusableValue): Reused => ({ value: stored.value, verification: stored.verification, provenance: { reusedFrom: "contact_data", ...stored.provenance } });

/** Looks up many rows of one column at once. Rows with nothing to reuse are absent. */
export async function findReusable(
  db: Db,
  input: { workspaceId: string; operation: EnrichmentOperation; rule: ReuseRule; rows: ReuseRow[] },
  now = new Date()
): Promise<Map<number, Reused>> {
  const out = new Map<number, Reused>();
  const { workspaceId, operation, rule } = input;
  if (!input.rows.length) return out;
  const since = new Date(now.getTime() - REUSE_DAYS * DAY_MS);
  const linked = input.rows.filter((r): r is ReuseRow & { prospectId: string } => r.prospectId !== null);
  const ids = [...new Set(linked.map((r) => r.prospectId))];
  const snapshots = new Map(
    (
      !ids.length ? [] : await db
        .select({ prospectId: prospectActivations.prospectId, snapshot: prospectActivations.snapshot })
        .from(prospectActivations)
        .where(and(eq(prospectActivations.workspaceId, workspaceId), inArray(prospectActivations.prospectId, ids)))
    ).map((r) => [r.prospectId, (r.snapshot ?? {}) as Record<string, unknown>])
  );
  const rows = linked.filter((r) => snapshots.has(r.prospectId) && samePerson(r.inputs, snapshots.get(r.prospectId)!));
  const unlinked = input.rows.filter((r) => r.prospectId === null && (!ABOUT_A_PERSON.has(operation) || personKey(r.inputs)));
  if (!rows.length && !unlinked.length) return out;
  const wanted = [...new Set(rows.map((r) => r.prospectId))];

  if (rows.length && (operation === "find_email" || operation === "find_phone")) {
    const contacts = await getReusableContacts(db, workspaceId, wanted, now);
    for (const row of rows) {
      const stored = contacts.get(row.prospectId)?.[operation === "find_email" ? "email" : "phone"];
      if (!stored) continue;
      if (operation === "find_email" && emailPasses(stored.verification, rule)) out.set(row.rowId, fromStored(stored));
      // A stored number doesn't say whether it is mobile or direct, so it serves only a column that takes either.
      if (operation === "find_phone" && (rule.phoneTypes?.length ?? 2) > 1) out.set(row.rowId, fromStored(stored));
    }
  }
  if (rows.length && operation === "verify_email") {
    const verdicts = await db
      .select()
      .from(emailVerifications)
      .where(and(eq(emailVerifications.workspaceId, workspaceId), inArray(emailVerifications.prospectId, wanted), gte(emailVerifications.verifiedAt, since)));
    for (const row of rows) {
      const verdict = verdicts.find((v) => v.prospectId === row.prospectId && v.status !== "unknown" && same(v.email, row.inputs.email));
      if (verdict) out.set(row.rowId, { value: verdict.status, verification: verdict.status, provenance: { reusedFrom: "email_verification", provider: verdict.provider, observedAt: verdict.verifiedAt.toISOString() } });
    }
  }
  if (rows.length && operation === "company_data") {
    const results = await db
      .select()
      .from(enrichmentResults)
      .where(and(eq(enrichmentResults.workspaceId, workspaceId), inArray(enrichmentResults.prospectId, wanted), eq(enrichmentResults.fieldName, "company"), gte(enrichmentResults.createdAt, since)))
      .orderBy(desc(enrichmentResults.createdAt));
    for (const row of rows) {
      const found = results.find((r) => r.prospectId === row.prospectId && !r.sourceProvider.startsWith("stub") && r.sourceProvider !== "internal_graph");
      if (!found) continue;
      const company = (found.fieldValueJson ?? {}) as CompanyData;
      const all: Record<string, unknown> = {
        industry: company.industry,
        headcount: company.employeeCount,
        location: [company.hqCity, company.hqCountry].filter(Boolean).join(", "),
        revenueBand: company.revenueBand,
        linkedinUrl: company.linkedinUrl,
        description: company.description,
      };
      const value = Object.fromEntries((rule.fields ?? Object.keys(all)).filter((f) => all[f]).map((f) => [f, all[f]]));
      if (Object.keys(value).length) out.set(row.rowId, { value, verification: null, provenance: { reusedFrom: "enrichment_result", provider: found.sourceProvider, observedAt: found.createdAt.toISOString() } });
    }
  }

  const left = [...rows.filter((r) => !out.has(r.rowId)), ...unlinked];
  if (!left.length) return out;
  const leftLinked = [...new Set(left.flatMap((r) => (r.prospectId ? [r.prospectId] : [])))];
  // Unlinked rows: earlier cells asked about the same domain, company, address or profile, narrowed further below.
  const asked = (role: keyof ColumnInputs) => sql`lower(${workbookCells.internalProvenance} -> 'inputs' ->> ${role})`;
  const values = (role: keyof ColumnInputs, key: (v: string) => string) => [...new Set(unlinked.flatMap((r) => (r.inputs[role]?.trim() ? [key(r.inputs[role]!)] : [])))];
  const byQuestion = [
    ...(values("companyDomain", domainOf).length ? [sql`${asked("companyDomain")} IN ${sql`(${sql.join(values("companyDomain", domainOf).map((v) => sql`${v}`), sql`, `)})`}`] : []),
    ...(values("linkedinUrl", (v) => v.trim().toLowerCase()).length ? [sql`${asked("linkedinUrl")} IS NOT NULL`] : []),
    ...(values("email", (v) => v.trim().toLowerCase()).length ? [sql`${asked("email")} IN ${sql`(${sql.join(values("email", (v) => v.trim().toLowerCase()).map((v) => sql`${v}`), sql`, `)})`}`] : []),
    ...(values("companyName", nameKey).length ? [sql`${asked("companyName")} IN ${sql`(${sql.join(values("companyName", nameKey).map((v) => sql`${v}`), sql`, `)})`}`] : []),
  ];
  const which = [
    ...(leftLinked.length ? [inArray(workbookRows.prospectId, leftLinked)] : []),
    ...(unlinked.length && byQuestion.length ? [sql`(${sql.join(byQuestion, sql` OR `)})`] : []),
  ];
  if (!which.length) return out;
  const earlier = await db
    .select({
      prospectId: workbookRows.prospectId,
      value: workbookCells.value,
      verification: workbookCells.verification,
      provenance: workbookCells.internalProvenance,
      config: workbookColumns.config,
    })
    .from(workbookRows)
    .innerJoin(workbooks, eq(workbooks.id, workbookRows.workbookId))
    .innerJoin(workbookColumns, and(eq(workbookColumns.workbookId, workbookRows.workbookId), eq(workbookColumns.type, "enrichment"), eq(workbookColumns.operation, operation)))
    .innerJoin(workbookCells, and(eq(workbookCells.workbookId, workbookRows.workbookId), eq(workbookCells.rowId, workbookRows.id), eq(workbookCells.columnId, workbookColumns.id)))
    .where(
      and(
        eq(workbooks.workspaceId, workspaceId),
        which.length === 1 ? which[0] : sql`(${sql.join(which, sql` OR `)})`,
        eq(workbookCells.state, "found"),
        // A value Skout fetched or the workspace's own key did; a copy of a copy would never grow old.
        sql`(${workbookCells.foundVia} = 'skout' OR ${workbookCells.foundVia} LIKE 'own_key:%')`,
        sql`${workbookCells.internalProvenance} ->> 'retrievedAt' >= ${since.toISOString()}`
      )
    )
    .orderBy(sql`${workbookCells.internalProvenance} ->> 'retrievedAt' DESC`);
  for (const row of left) {
    const mine = row.prospectId === null ? personKey(row.inputs) : null;
    const cell = earlier.find((c) => {
      if (c.value === null) return false;
      const theirs = (c.provenance as { inputs?: ColumnInputs } | null)?.inputs;
      if (row.prospectId !== null ? c.prospectId !== row.prospectId : ABOUT_A_PERSON.has(operation) && personKey(theirs) !== mine) return false;
      if (operation === "find_email") return emailPasses(c.verification ?? "unverified", rule);
      if (operation === "find_phone") return (rule.phoneTypes?.length ?? 2) > 1;
      // A verdict is about one address, a company's data or domain about the company that was asked about.
      const asked = (c.provenance as { inputs?: ColumnInputs } | null)?.inputs;
      const sameAs = (...roles: Array<keyof ColumnInputs>) => asked !== undefined && roles.every((role) => same(asked[role] ?? "", row.inputs[role] ?? ""));
      if (operation === "verify_email") return sameAs("email");
      if (operation === "company_domain") return sameAs("companyName");
      if (operation === "company_data" && !sameAs("companyDomain", "companyName")) return false;
      return Boolean(rule.fields?.every((f) => (c.value as Record<string, unknown>)[f] !== undefined));
    });
    if (cell) {
      out.set(row.rowId, {
        value: cell.value,
        verification: cell.verification,
        provenance: { reusedFrom: "workbook_cell", observedAt: (cell.provenance as { retrievedAt?: string }).retrievedAt, original: cell.provenance },
      });
    }
  }
  return out;
}
