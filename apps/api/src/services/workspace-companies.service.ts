import { and, desc, eq, ilike, isNotNull, or, sql } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { generateCompanyId, normalizeDomain } from "@skout/shared";

const { workspaceCompanies, prospectActivations } = schema;

export type CompanyDetails = {
  industry?: string;
  subIndustry?: string;
  companyDescription?: string;
  keywords?: string[];
  country?: string;
  state?: string;
  city?: string;
  companySize?: string;
  employeeCount?: number;
  companyStage?: string;
  annualRevenue?: string;
  revenueRange?: string;
  totalFundingRaised?: string;
  lastFundingDate?: string;
  lastFundingRound?: string;
  investors?: string[];
  crmUsed?: string;
  techStackKeywords?: string[];
};

export type CompanyOption = {
  companyId: string;
  name: string;
  domain: string;
  /** "manual": added on the Add company form; "prospects": seen on people already in the workspace. */
  source: "manual" | "prospects";
  details?: CompanyDetails;
};

/** Saves (or updates) a hand-entered company, keyed by its domain. */
export async function saveWorkspaceCompany(
  db: Db,
  workspaceId: string,
  userId: string,
  input: { name: string; domain: string; details: CompanyDetails }
): Promise<CompanyOption> {
  const domain = normalizeDomain(input.domain);
  const companyId = generateCompanyId(domain);
  const [row] = await db
    .insert(workspaceCompanies)
    .values({ workspaceId, companyId, domain, name: input.name.trim(), details: input.details, createdBy: userId })
    .onConflictDoUpdate({
      target: [workspaceCompanies.workspaceId, workspaceCompanies.companyId],
      set: { name: input.name.trim(), details: input.details, updatedAt: new Date() },
    })
    .returning();
  return { companyId: row!.companyId, name: row!.name, domain: row!.domain, source: "manual", details: row!.details as CompanyDetails };
}

export async function getWorkspaceCompany(db: Db, workspaceId: string, companyId: string) {
  const [row] = await db
    .select()
    .from(workspaceCompanies)
    .where(and(eq(workspaceCompanies.workspaceId, workspaceId), eq(workspaceCompanies.companyId, companyId)))
    .limit(1);
  return row ? { ...row, details: row.details as CompanyDetails } : null;
}

/**
 * Companies to offer as a person's current company: hand-entered ones first, then the companies
 * of people already in the workspace. One entry per domain.
 */
export async function listWorkspaceCompanies(db: Db, workspaceId: string, q = "", limit = 20): Promise<CompanyOption[]> {
  const term = q.trim();
  const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const manual = await db
    .select()
    .from(workspaceCompanies)
    .where(
      and(
        eq(workspaceCompanies.workspaceId, workspaceId),
        term ? or(ilike(workspaceCompanies.name, like), ilike(workspaceCompanies.domain, like)) : undefined
      )
    )
    .orderBy(desc(workspaceCompanies.updatedAt))
    .limit(limit);

  const domainExpr = sql<string>`lower(${prospectActivations.snapshot}->>'companyDomain')`;
  const nameExpr = sql<string>`max(${prospectActivations.snapshot}->>'companyName')`;
  const seen = await db
    .select({ domain: domainExpr, name: nameExpr })
    .from(prospectActivations)
    .where(
      and(
        eq(prospectActivations.workspaceId, workspaceId),
        isNotNull(sql`${prospectActivations.snapshot}->>'companyDomain'`),
        term
          ? or(
              sql`${prospectActivations.snapshot}->>'companyDomain' ilike ${like}`,
              sql`${prospectActivations.snapshot}->>'companyName' ilike ${like}`
            )
          : undefined
      )
    )
    .groupBy(domainExpr)
    .orderBy(sql`count(*) desc`)
    .limit(limit);

  const out: CompanyOption[] = manual.map((r) => ({
    companyId: r.companyId,
    name: r.name,
    domain: r.domain,
    source: "manual",
    details: r.details as CompanyDetails,
  }));
  const have = new Set(out.map((c) => c.domain));
  for (const s of seen) {
    if (!s.domain || have.has(s.domain)) continue;
    have.add(s.domain);
    out.push({ companyId: generateCompanyId(s.domain), name: s.name || s.domain, domain: s.domain, source: "prospects" });
  }
  return out.slice(0, limit);
}
