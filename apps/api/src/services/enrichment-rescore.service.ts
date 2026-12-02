import type { Db } from "@skout/db";
import type { SkoutEvent } from "@skout/shared";
import { createLogger } from "@skout/observability";
import type { Env } from "../config/env.js";
import { buildEnrichmentService } from "./enrichment/index.js";
import type { ProspectSnapshot } from "./enrichment/index.js";
import type { IcpConfig } from "./enrichment/ai-client.js";
import { getWorkspaceIcp, isIcpConfigured } from "./icp.service.js";
import { ListScoreService } from "./list-score.service.js";

const log = createLogger("enrichment-rescore");

export type RescoreOutcome =
  | "rescored"
  | "list_rescore_started"
  | "skipped_disabled"
  | "skipped_no_icp"
  | "skipped_no_target"
  | "skipped_no_snapshot"
  | "skipped_fresh_score"
  | "skipped_no_credits";

export function isRescoreOnEnrichmentEnabled(icp: IcpConfig): boolean {
  return icp.autoRescoreOnEnrichment === true;
}

/**
 * R14 (AI-native review S3) — an `enrichment.completed` event re-scores what was enriched, so the
 * ICP score reflects the enriched firmographics instead of waiting for a manual list-score run.
 *
 * Opt-in per workspace (ICP `autoRescoreOnEnrichment`) because scoring spends credits. A prospect
 * whose score is already newer than the event (the enrichment run re-scored it itself) is left
 * alone, and running out of credits is a skip, not a retry loop.
 */
export async function rescoreAfterEnrichment(db: Db, config: Env, event: SkoutEvent): Promise<RescoreOutcome> {
  const workspaceId = event.tenantId;
  const data = event.data as { prospectId?: unknown; listId?: unknown };
  const icp = await getWorkspaceIcp(db, workspaceId);
  if (!isRescoreOnEnrichmentEnabled(icp)) return "skipped_disabled";
  if (!isIcpConfigured(icp)) return "skipped_no_icp";

  if (typeof data.listId === "string" && data.listId) {
    try {
      await new ListScoreService(db, config).start(workspaceId, data.listId);
      return "list_rescore_started";
    } catch (err) {
      if ((err as { name?: string }).name === "InsufficientCreditsError") return "skipped_no_credits";
      throw err;
    }
  }

  if (typeof data.prospectId !== "string" || !data.prospectId) return "skipped_no_target";
  const svc = buildEnrichmentService(db, config);
  const activation = await svc.getActivation(workspaceId, data.prospectId);
  const snapshot = (activation?.snapshot ?? null) as Partial<ProspectSnapshot> | null;
  if (!snapshot?.companyDomain) return "skipped_no_snapshot";

  const stored = await svc.getScoreForProspect(workspaceId, data.prospectId);
  if (stored?.scoredAt && new Date(stored.scoredAt).getTime() >= new Date(event.occurredAt).getTime()) {
    return "skipped_fresh_score";
  }

  try {
    await svc.score(workspaceId, { ...snapshot, companyDomain: snapshot.companyDomain, prospectId: data.prospectId }, icp);
    log.info("re-scored prospect after enrichment", { workspaceId, prospectId: data.prospectId, eventId: event.id });
    return "rescored";
  } catch (err) {
    if ((err as { name?: string }).name === "InsufficientCreditsError") return "skipped_no_credits";
    throw err;
  }
}
