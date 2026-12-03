import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SkoutEvent } from "@skout/shared";

const getWorkspaceIcp = vi.fn();
vi.mock("./icp.service.js", () => ({
  getWorkspaceIcp: (...a: unknown[]) => getWorkspaceIcp(...a),
  isIcpConfigured: (icp: { industries?: string[] }) => Boolean(icp.industries?.length),
}));
const svc = { getActivation: vi.fn(), getScoreForProspect: vi.fn(), score: vi.fn() };
vi.mock("./enrichment/index.js", () => ({ buildEnrichmentService: () => svc }));
const listStart = vi.fn();
vi.mock("./list-score.service.js", () => ({ ListScoreService: class { start = listStart; } }));

const { rescoreAfterEnrichment } = await import("./enrichment-rescore.service.js");

const ICP_ON = { industries: ["SaaS"], autoRescoreOnEnrichment: true };
const at = "2026-12-01T10:00:00.000Z";
const event = (data: Record<string, unknown>): SkoutEvent => ({
  id: "e-1",
  type: "enrichment.completed",
  version: "1",
  tenantId: "ws-1",
  aggregateId: "a",
  correlationId: "e-1",
  occurredAt: at,
  data,
});

beforeEach(() => {
  vi.clearAllMocks();
  getWorkspaceIcp.mockResolvedValue(ICP_ON);
  svc.getActivation.mockResolvedValue({ snapshot: { companyDomain: "acme.com", title: "VP Sales" } });
  svc.getScoreForProspect.mockResolvedValue({ scoredAt: "2026-11-30T00:00:00.000Z" });
  svc.score.mockResolvedValue({ icpScore: 80 });
});

describe("rescoreAfterEnrichment (R14)", () => {
  it("does nothing unless the workspace opted in — scoring spends credits", async () => {
    getWorkspaceIcp.mockResolvedValue({ industries: ["SaaS"] });
    expect(await rescoreAfterEnrichment({} as never, {} as never, event({ prospectId: "p-1" }))).toBe("skipped_disabled");
    expect(svc.score).not.toHaveBeenCalled();
  });

  it("re-scores the enriched prospect from its stored snapshot", async () => {
    expect(await rescoreAfterEnrichment({} as never, {} as never, event({ prospectId: "p-1" }))).toBe("rescored");
    expect(svc.score).toHaveBeenCalledWith("ws-1", expect.objectContaining({ prospectId: "p-1", companyDomain: "acme.com" }), ICP_ON);
  });

  it("leaves a score that is already newer than the enrichment (no double charge)", async () => {
    svc.getScoreForProspect.mockResolvedValue({ scoredAt: "2026-12-01T10:00:05.000Z" });
    expect(await rescoreAfterEnrichment({} as never, {} as never, event({ prospectId: "p-1" }))).toBe("skipped_fresh_score");
    expect(svc.score).not.toHaveBeenCalled();
  });

  it("treats running out of credits as a skip, not a retry", async () => {
    svc.score.mockRejectedValue(Object.assign(new Error("insufficient"), { name: "InsufficientCreditsError" }));
    expect(await rescoreAfterEnrichment({} as never, {} as never, event({ prospectId: "p-1" }))).toBe("skipped_no_credits");
  });

  it("starts a list re-score for a list enrichment batch", async () => {
    expect(await rescoreAfterEnrichment({} as never, {} as never, event({ listId: "l-1" }))).toBe("list_rescore_started");
    expect(listStart).toHaveBeenCalledWith("ws-1", "l-1");
  });

  it("skips events with nothing to score", async () => {
    expect(await rescoreAfterEnrichment({} as never, {} as never, event({ runId: "r-1" }))).toBe("skipped_no_target");
  });
});
