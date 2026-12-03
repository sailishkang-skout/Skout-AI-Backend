import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, schema } from "@skout/db";
import { eq } from "drizzle-orm";
import { loadEnv } from "../config/env.js";
import { buildEntityContext } from "./context.service.js";
import { recordSignal } from "./signal.service.js";

/** R15 — the Context Service reads one workspace only, and tags each fact's trust level. */
describe("buildEntityContext (prospect)", () => {
  const config = loadEnv();
  const { db, sql } = createDb(config.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/skout");
  const prospectId = `ctx-prospect-${Date.now()}`;
  const ws: string[] = [];

  beforeAll(async () => {
    for (const n of [1, 2]) {
      const [w] = await db.insert(schema.workspaces).values({ name: `Ctx ${n} ${Date.now()}`, slug: `ctx-${n}-${Date.now()}` }).returning();
      ws.push(w!.id);
    }
    await db.insert(schema.prospectActivations).values({
      workspaceId: ws[0]!,
      prospectId,
      companyId: "acme-co",
      snapshot: { fullName: "Ada Lovelace", title: "VP Sales", companyName: "Acme" },
    });
    await db.insert(schema.prospectScores).values({ workspaceId: ws[0]!, prospectId, score: 82, priority: "high", painPoints: [], scoredAt: new Date() });
    await recordSignal(db, { workspaceId: ws[0]!, entityType: "prospect", entityId: prospectId, signalType: "recent_hiring" });
    // The same prospect in another workspace, with a signal that must not leak.
    await db.insert(schema.prospectActivations).values({ workspaceId: ws[1]!, prospectId, companyId: "acme-co", snapshot: { fullName: "Ada Lovelace" } });
    await recordSignal(db, { workspaceId: ws[1]!, entityType: "prospect", entityId: prospectId, signalType: "budget_freeze", reason: "private reply text" });
  });

  afterAll(async () => {
    await db.delete(schema.signals).where(eq(schema.signals.entityId, prospectId));
    await db.delete(schema.prospectScores).where(eq(schema.prospectScores.prospectId, prospectId));
    await db.delete(schema.prospectActivations).where(eq(schema.prospectActivations.prospectId, prospectId));
    for (const id of ws) await db.delete(schema.workspaces).where(eq(schema.workspaces.id, id));
    await sql.end();
  });

  it("returns the record, its score and signals, each with a trust level", async () => {
    const ctx = await buildEntityContext(db, { workspaceId: ws[0]!, entity: { type: "prospect", id: prospectId } });
    expect(ctx?.label).toBe("Ada Lovelace");
    expect(ctx?.facts.find((f) => f.kind === "entity")).toMatchObject({ assertion: "verified" });
    expect(ctx?.facts.find((f) => f.kind === "score")).toMatchObject({ assertion: "inferred", text: expect.stringContaining("82/100") });
    expect(ctx?.facts.find((f) => f.kind === "signal")?.text).toContain("recent_hiring");
  });

  it("never includes another workspace's signals for the same prospect", async () => {
    const ctx = await buildEntityContext(db, { workspaceId: ws[0]!, entity: { type: "prospect", id: prospectId } });
    expect(JSON.stringify(ctx)).not.toContain("budget_freeze");
    const other = await buildEntityContext(db, { workspaceId: ws[1]!, entity: { type: "prospect", id: prospectId } });
    expect(other?.facts.find((f) => f.kind === "score")).toBeUndefined();
  });

  it("returns null for a record that is not in the workspace", async () => {
    expect(await buildEntityContext(db, { workspaceId: ws[0]!, entity: { type: "prospect", id: "not-here" } })).toBeNull();
  });
});
