import { eq, sql } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedTo } from "@skout/db";
import type { IcpConfig, OnboardingProfile } from "./enrichment/ai-client.js";

const { workspaceIcp } = schema;

interface MemoryIcp {
  config: IcpConfig;
  version: number;
}

/** In-memory fallback when DATABASE_URL is unset. */
const memoryIcpByWorkspace = new Map<string, MemoryIcp>();

export async function getWorkspaceIcp(db: Db | null, workspaceId: string): Promise<IcpConfig> {
  if (!db) {
    return memoryIcpByWorkspace.get(workspaceId)?.config ?? {};
  }
  const [row] = await db.select().from(workspaceIcp).where(scopedTo(workspaceIcp, workspaceId));
  if (!row) return {};
  const cfg = row.config as Record<string, unknown>;
  return {
    industries: cfg.industries as string[] | undefined,
    countries: cfg.countries as string[] | undefined,
    seniorities: cfg.seniorities as string[] | undefined,
    titles: cfg.titles as string[] | undefined,
    keywords: cfg.keywords as string[] | undefined,
    minEmployees: cfg.minEmployees as number | undefined,
    maxEmployees: cfg.maxEmployees as number | undefined,
    companyName: typeof cfg.companyName === "string" ? cfg.companyName : undefined,
    productDescription:
      typeof cfg.productDescription === "string" ? cfg.productDescription : undefined,
    customerPainPoints: cfg.customerPainPoints as string[] | undefined,
    autoRescoreOnChange: cfg.autoRescoreOnChange as boolean | undefined,
    autoRescoreOnEnrichment: cfg.autoRescoreOnEnrichment as boolean | undefined,
    phoneScoreGate: typeof cfg.phoneScoreGate === "number" ? cfg.phoneScoreGate : undefined,
    onboarding: cfg.onboarding as OnboardingProfile | undefined,
  };
}

/**
 * Persist ICP. Settings saves often omit `onboarding`; always preserve an existing
 * onboarding profile (especially `completedAt`) so the setup gate does not reopen.
 */
export function mergeIcpConfig(
  existing: IcpConfig,
  incoming: Omit<IcpConfig, "phoneScoreGate"> & { phoneScoreGate?: number | null }
): IcpConfig {
  const onboarding =
    incoming.onboarding === undefined
      ? existing.onboarding
      : {
          ...existing.onboarding,
          ...incoming.onboarding,
          completedAt: incoming.onboarding.completedAt ?? existing.onboarding?.completedAt,
        };

  // Absent keeps the stored phone gate (other settings saves omit it); explicit null clears it.
  const { phoneScoreGate: incomingGate, ...rest } = incoming;
  const phoneScoreGate = incomingGate === undefined ? existing.phoneScoreGate : (incomingGate ?? undefined);

  return { ...rest, onboarding, ...(phoneScoreGate === undefined ? {} : { phoneScoreGate }) };
}

/** ICP fields that never change a score: editing only these keeps the ICP version (no rescore, no stale scores). */
const NON_SCORING_ICP_KEYS = new Set<string>(["phoneScoreGate", "autoRescoreOnChange", "autoRescoreOnEnrichment"]);

/** Stable form for comparison: sorted keys and list items; absent, null, "" and empty lists/objects dropped. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) {
    const items = v.map(canonical).filter((x) => x !== undefined);
    if (items.length === 0) return undefined;
    return items.map((x) => JSON.stringify(x)).sort();
  }
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      const c = canonical((v as Record<string, unknown>)[k]);
      if (c !== undefined) out[k] = c;
    }
    return Object.keys(out).length ? out : undefined;
  }
  if (v === null || v === undefined || v === "") return undefined;
  return v;
}

/** True when the part of the ICP that scoring reads differs between the two configs. */
export function scoringConfigChanged(a: IcpConfig, b: IcpConfig): boolean {
  const scoringPart = (c: IcpConfig) =>
    JSON.stringify(canonical(Object.fromEntries(Object.entries(c).filter(([k]) => !NON_SCORING_ICP_KEYS.has(k)))) ?? null);
  return scoringPart(a) !== scoringPart(b);
}

export async function setWorkspaceIcp(
  db: Db | null,
  workspaceId: string,
  config: Omit<IcpConfig, "phoneScoreGate"> & { phoneScoreGate?: number | null }
) {
  const existing = await getWorkspaceIcp(db, workspaceId);
  const merged = mergeIcpConfig(existing, config);

  // Only a scoring-relevant change bumps the version (which marks scores stale and starts a rescore);
  // e.g. a phone-threshold-only edit keeps it.
  const bump = scoringConfigChanged(existing, merged);

  if (!db) {
    const prev = memoryIcpByWorkspace.get(workspaceId);
    const version = prev ? prev.version + (bump ? 1 : 0) : 1;
    memoryIcpByWorkspace.set(workspaceId, { config: merged, version });
    return { workspaceId, config: merged, version };
  }
  const [row] = await db
    .insert(workspaceIcp)
    .values({ workspaceId, config: merged, version: 1 })
    .onConflictDoUpdate({
      target: workspaceIcp.workspaceId,
      set: {
        config: merged,
        version: bump ? sql`${workspaceIcp.version} + 1` : workspaceIcp.version,
        updatedAt: new Date(),
      },
    })
    .returning();
  return row;
}

export async function getWorkspaceIcpVersion(db: Db | null, workspaceId: string): Promise<number> {
  if (!db) return memoryIcpByWorkspace.get(workspaceId)?.version ?? 0;
  const [row] = await db.select().from(workspaceIcp).where(scopedTo(workspaceIcp, workspaceId));
  return row?.version ?? 0;
}

export function isIcpConfigured(icp: IcpConfig): boolean {
  return Boolean(
    icp.industries?.length ||
      icp.countries?.length ||
      icp.seniorities?.length ||
      icp.titles?.length ||
      icp.keywords?.length ||
      icp.customerPainPoints?.length ||
      icp.companyName ||
      icp.productDescription ||
      icp.minEmployees != null ||
      icp.maxEmployees != null
  );
}
