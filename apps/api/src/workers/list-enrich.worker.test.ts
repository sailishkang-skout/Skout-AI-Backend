import { beforeEach, describe, expect, it, vi } from "vitest";

const svc = { runListEnrichment: vi.fn(), failListEnrichment: vi.fn() };
const emit = vi.fn();
vi.mock("../services/enrichment/index.js", () => ({ buildEnrichmentService: () => svc }));
vi.mock("../services/skout-event.service.js", () => ({ emitSkoutEvent: (...a: unknown[]) => emit(...a) }));

const { runListEnrichJob } = await import("./list-enrich.worker.js");

const db = {} as never;
const config = {} as never;
const payload = { batchId: "b1", workspaceId: "w1", listId: "l1", fields: ["email" as const] };

beforeEach(() => {
  vi.clearAllMocks();
  emit.mockResolvedValue(undefined);
  svc.failListEnrichment.mockResolvedValue(undefined);
});

describe("runListEnrichJob", () => {
  it("enriches into the route's batch and announces completion", async () => {
    svc.runListEnrichment.mockResolvedValue({ id: "b1", status: "completed", total: 3 });
    await runListEnrichJob(db, config, payload);
    expect(svc.runListEnrichment).toHaveBeenCalledWith("w1", "l1", "b1", { fields: ["email"] });
    expect(emit).toHaveBeenCalledWith(db, config, expect.objectContaining({
      type: "enrichment.completed",
      tenantId: "w1",
      data: expect.objectContaining({ batchId: "b1", listId: "l1", trigger: "list_enrich" }),
    }));
  });

  it("announces nothing when every member failed", async () => {
    svc.runListEnrichment.mockResolvedValue({ id: "b1", status: "failed", total: 3 });
    await runListEnrichJob(db, config, payload);
    expect(emit).not.toHaveBeenCalled();
  });

  it("marks the batch failed when the run crashes, so the client stops polling", async () => {
    svc.runListEnrichment.mockRejectedValue(new Error("db gone"));
    await expect(runListEnrichJob(db, config, payload)).rejects.toThrow("db gone");
    expect(svc.failListEnrichment).toHaveBeenCalledWith("b1");
  });
});
