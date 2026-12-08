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

/** What a lookup asked: the person, the address or the company. Null when the inputs say too little to match anything. */
function askedKey(operation: EnrichmentOperation, inputs: ColumnInputs | undefined): string | null {
  const text = (role: keyof ColumnInputs) => String(inputs?.[role] ?? "").trim().toLowerCase();
  if (ABOUT_A_PERSON.has(operation)) return personKey(inputs);
  if (operation === "verify_email") return text("email") || null;
  if (operation === "company_domain") return text("companyName") || null;
  return text("companyDomain") || text("companyName") ? JSON.stringify([text("companyDomain"), text("companyName")]) : null;
}

/** A value Skout or the workspace's own key fetched, recently enough: a copy of a copy would never grow old. */
const paidSince = (since: Date) => [
  eq(workbookCells.state, "found"),
  sql`(${workbookCells.foundVia} = 'skout' OR ${workbookCells.foundVia} LIKE 'own_key:%')`,
  sql`${workbookCells.internalProvenance} ->> 'retrievedAt' >= ${since.toISOString()}`,
];

interface Where {
  workbookId: string;
  rowId: number;
  columnId: string;
}

/** The newest cells kept for one question: far more than a column's rule could turn down. */
const PER_KEY = 20;

/**
 * Where the workspace's paid cells are, by what each asked. Read once, then shared by every lookup given the same
 * object: a run's preview asks about 500 rows at a time, and reading the cells again for each 500 made starting a run on
 * 100,000 rows take minutes (WB2-110). The read names the workspace's workbooks, so it touches only their partitions of
 * `workbook_cells`, which is shared by every workspace and has no index but its key.
 */
export function earlierCells(workspaceId: string, operation: EnrichmentOperation) {
  let read: Promise<Map<string, Where[]>> | null = null;
  const load = async (db: Db, since: Date) => {
    const columns = await db
      .select({ workbookId: workbookColumns.workbookId, columnId: workbookColumns.id })
      .from(workbookColumns)
      .innerJoin(workbooks, and(eq(workbooks.id, workbookColumns.workbookId), eq(workbooks.workspaceId, workspaceId)))
      .where(and(eq(workbookColumns.type, "enrichment"), eq(workbookColumns.operation, operation)));
    const byKey = new Map<string, Where[]>();
    if (!columns.length) return byKey;
    const cells = await db
      .select({ workbookId: workbookCells.workbookId, rowId: workbookCells.rowId, columnId: workbookCells.columnId, inputs: sql<ColumnInputs>`${workbookCells.internalProvenance} -> 'inputs'` })
      .from(workbookCells)
      .where(
        and(
          inArray(workbookCells.workbookId, [...new Set(columns.map((c) => c.workbookId))]),
          inArray(workbookCells.columnId, columns.map((c) => c.columnId)),
          sql`${workbookCells.internalProvenance} -> 'inputs' IS NOT NULL`,
          ...paidSince(since)
        )
      )
      .orderBy(sql`${workbookCells.internalProvenance} ->> 'retrievedAt' DESC`);
    for (const { inputs, ...at } of cells) {
      const key = askedKey(operation, inputs);
      if (key === null) continue;
      const kept = byKey.get(key);
      if (!kept) byKey.set(key, [at]);
      else if (kept.length < PER_KEY) kept.push(at);
    }
    return byKey;
  };
  return {
    byKey(db: Db, since: Date) {
      read ??= load(db, since).catch((error) => {
        read = null;
        throw error;
      });
      return read;
    },
    /** A value paid for after the read, so that a later row of the same person is not charged for it again. */
    async add(inputs: ColumnInputs, at: Where) {
      if (!read) return;
      const byKey = await read.catch(() => null);
      const key = askedKey(operation, inputs);
      if (byKey && key !== null) byKey.set(key, [at, ...(byKey.get(key) ?? [])].slice(0, PER_KEY));
    },
  };
}
export type EarlierCells = ReturnType<typeof earlierCells>;

/** Whether a stored email is good enough for the column's rule. */
const emailPasses = (verification: string, rule: ReuseRule) =>
  (rule.mustBeValid ?? true) ? verification === "valid" || (verification === "catch_all" && Boolean(rule.acceptCatchAll)) : verification !== "invalid";

const fromStored = (stored: ReusableValue): Reused => ({ value: stored.value, verification: stored.verification, provenance: { reusedFrom: "contact_data", ...stored.provenance } });

/** Looks up many rows of one column at once. Rows with nothing to reuse are absent. */
export async function findReusable(
  db: Db,
  input: { workspaceId: string; operation: EnrichmentOperation; rule: ReuseRule; rows: ReuseRow[]; earlier?: EarlierCells },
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

  const leftLinked = rows.filter((r) => !out.has(r.rowId));
  /** Whether a stored cell's value is good enough for this column. */
  const passes = (cell: EarlierCell, row: ReuseRow): boolean => {
    if (cell.value === null) return false;
    if (operation === "find_email") return emailPasses(cell.verification ?? "unverified", rule);
    if (operation === "find_phone") return (rule.phoneTypes?.length ?? 2) > 1;
    // A verdict is about one address, a company's data or domain about the company that was asked about.
    const asked = (cell.provenance as { inputs?: ColumnInputs } | null)?.inputs;
    const sameAs = (...roles: Array<keyof ColumnInputs>) => asked !== undefined && roles.every((role) => same(asked[role] ?? "", row.inputs[role] ?? ""));
    if (operation === "verify_email") return sameAs("email");
    if (operation === "company_domain") return sameAs("companyName");
    if (operation === "company_data" && !sameAs("companyDomain", "companyName")) return false;
    return Boolean(rule.fields?.every((f) => (cell.value as Record<string, unknown>)[f] !== undefined));
  };
  const copy = (row: ReuseRow, cell: EarlierCell | undefined) => {
    if (!cell) return;
    out.set(row.rowId, {
      value: cell.value,
      verification: cell.verification,
      provenance: { reusedFrom: "workbook_cell", observedAt: (cell.provenance as { retrievedAt?: string }).retrievedAt, original: cell.provenance },
    });
  };
  const newestFirst = sql`${workbookCells.internalProvenance} ->> 'retrievedAt' DESC`;
  const content = { value: workbookCells.value, verification: workbookCells.verification, provenance: workbookCells.internalProvenance };

  // Rows linked to a prospect: that prospect's rows are found by their own index.
  if (leftLinked.length) {
    const cells = await db
      .select({ prospectId: workbookRows.prospectId, ...content })
      .from(workbookRows)
      .innerJoin(workbooks, eq(workbooks.id, workbookRows.workbookId))
      .innerJoin(workbookColumns, and(eq(workbookColumns.workbookId, workbookRows.workbookId), eq(workbookColumns.type, "enrichment"), eq(workbookColumns.operation, operation)))
      .innerJoin(workbookCells, and(eq(workbookCells.workbookId, workbookRows.workbookId), eq(workbookCells.rowId, workbookRows.id), eq(workbookCells.columnId, workbookColumns.id)))
      .where(and(eq(workbooks.workspaceId, workspaceId), inArray(workbookRows.prospectId, [...new Set(leftLinked.map((r) => r.prospectId))]), ...paidSince(since)))
      .orderBy(newestFirst);
    const byProspect = new Map<string, typeof cells>();
    for (const cell of cells) byProspect.set(cell.prospectId!, [...(byProspect.get(cell.prospectId!) ?? []), cell]);
    for (const row of leftLinked) copy(row, byProspect.get(row.prospectId)?.find((cell) => passes(cell, row)));
  }

  // Unlinked rows: earlier cells that asked the same question, whoever asked it.
  const asking = unlinked.flatMap((row) => {
    const key = askedKey(operation, row.inputs);
    return key === null ? [] : [{ row, key }];
  });
  if (!asking.length) return out;
  const byKey = await (input.earlier ?? earlierCells(workspaceId, operation)).byKey(db, since);
  const places = [...new Set(asking.map((a) => a.key))].flatMap((key) => byKey.get(key) ?? []);
  if (!places.length) return out;
  const id = (at: Pick<Where, "rowId" | "columnId">) => `${at.rowId}:${at.columnId}`;
  // Read again as they are now: a cell edited, replaced or erased since then no longer counts.
  const cells = await db
    .select({ rowId: workbookCells.rowId, columnId: workbookCells.columnId, ...content })
    .from(workbookCells)
    .where(
      and(
        inArray(workbookCells.workbookId, [...new Set(places.map((p) => p.workbookId))]),
        inArray(workbookCells.rowId, [...new Set(places.map((p) => p.rowId))]),
        inArray(workbookCells.columnId, [...new Set(places.map((p) => p.columnId))]),
        ...paidSince(since)
      )
    );
  const found = new Map(cells.map((cell) => [id(cell), cell]));
  for (const { row, key } of asking) {
    const cell = (byKey.get(key) ?? [])
      .map((at) => found.get(id(at)))
      .find((c) => c !== undefined && askedKey(operation, (c.provenance as { inputs?: ColumnInputs } | null)?.inputs) === key && passes(c, row));
    copy(row, cell);
  }
  return out;
}

interface EarlierCell {
  value: unknown;
  verification: string | null;
  provenance: Record<string, unknown> | null;
}
