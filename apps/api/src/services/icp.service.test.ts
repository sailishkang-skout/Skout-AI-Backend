import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { mergeIcpConfig, scoringConfigChanged, setWorkspaceIcp } from "./icp.service.js";

describe("mergeIcpConfig", () => {
  it("keeps the stored phoneScoreGate when the incoming payload omits it", () => {
    expect(mergeIcpConfig({ phoneScoreGate: 30 }, { industries: ["SaaS"] }).phoneScoreGate).toBe(30);
  });

  it("clears phoneScoreGate on explicit null and replaces it on a number", () => {
    expect(mergeIcpConfig({ phoneScoreGate: 30 }, { phoneScoreGate: null })).not.toHaveProperty("phoneScoreGate");
    expect(mergeIcpConfig({ phoneScoreGate: 30 }, { phoneScoreGate: 50 }).phoneScoreGate).toBe(50);
  });

  it("preserves existing onboarding when the incoming payload omits it", () => {
    const existing = {
      industries: ["SaaS"],
      onboarding: { completedAt: "2026-01-01T00:00:00.000Z", goals: ["Pipeline"] },
    };
    const incoming = { industries: ["SaaS", "Software"], countries: ["US"] };

    expect(mergeIcpConfig(existing, incoming)).toEqual({
      industries: ["SaaS", "Software"],
      countries: ["US"],
      onboarding: { completedAt: "2026-01-01T00:00:00.000Z", goals: ["Pipeline"] },
    });
  });

  it("keeps completedAt when a partial onboarding update omits it", () => {
    const existing = {
      onboarding: { completedAt: "2026-01-01T00:00:00.000Z", crm: "HubSpot" },
    };
    const incoming = {
      onboarding: { crm: "Salesforce", goals: ["Outbound"] },
    };

    expect(mergeIcpConfig(existing, incoming).onboarding).toEqual({
      completedAt: "2026-01-01T00:00:00.000Z",
      crm: "Salesforce",
      goals: ["Outbound"],
    });
  });

  it("allows wizard finish to set completedAt", () => {
    const existing = { onboarding: { goals: ["Pipeline"] } };
    const incoming = {
      industries: ["SaaS"],
      onboarding: { completedAt: "2026-07-24T00:00:00.000Z", goals: ["Pipeline"] },
    };

    expect(mergeIcpConfig(existing, incoming).onboarding?.completedAt).toBe(
      "2026-07-24T00:00:00.000Z"
    );
  });
});

describe("scoringConfigChanged", () => {
  it("ignores the phone threshold and the rescore toggles", () => {
    const base = { industries: ["SaaS"], titles: ["CTO"], phoneScoreGate: 30, autoRescoreOnChange: true };
    expect(scoringConfigChanged(base, { ...base, phoneScoreGate: 70 })).toBe(false);
    expect(scoringConfigChanged(base, { ...base, autoRescoreOnChange: false, autoRescoreOnEnrichment: true })).toBe(false);
    const { phoneScoreGate: _gate, ...noGate } = base;
    expect(scoringConfigChanged(base, noGate)).toBe(false);
  });

  it("is stable across key order, list order and absent vs empty lists", () => {
    expect(scoringConfigChanged({ industries: ["A", "B"], titles: ["CTO"] }, { titles: ["CTO"], industries: ["B", "A"] })).toBe(false);
    expect(scoringConfigChanged({ industries: ["A"], keywords: [] }, { industries: ["A"] })).toBe(false);
    expect(scoringConfigChanged({ industries: ["A"], companyName: undefined }, { industries: ["A"] })).toBe(false);
  });

  it("detects scoring-relevant changes", () => {
    expect(scoringConfigChanged({ industries: ["A"] }, { industries: ["A", "B"] })).toBe(true);
    expect(scoringConfigChanged({ minEmployees: 10 }, { minEmployees: 20 })).toBe(true);
    expect(scoringConfigChanged({ productDescription: "x" }, { productDescription: "y" })).toBe(true);
    expect(scoringConfigChanged({ onboarding: { people: { departments: ["Sales"] } } }, { onboarding: { people: { departments: ["Eng"] } } })).toBe(true);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("setWorkspaceIcp (db) version", () => {
  const { db, sql } = createDb(process.env.DATABASE_URL ?? "");
  const workspaceId = randomUUID();
  afterAll(async () => {
    await db.delete(schema.workspaceIcp).where(eq(schema.workspaceIcp.workspaceId, workspaceId));
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, workspaceId));
    await sql.end();
  });

  it("keeps the version for a phone-threshold-only edit and bumps it for an industries edit", async () => {
    await db.insert(schema.workspaces).values({ id: workspaceId, name: `ICP ${workspaceId.slice(0, 6)}`, slug: `icp-${workspaceId}` });
    const first = await setWorkspaceIcp(db, workspaceId, { industries: ["Software"], phoneScoreGate: 40 });
    const gateOnly = await setWorkspaceIcp(db, workspaceId, { industries: ["Software"], phoneScoreGate: 70 });
    expect(gateOnly?.version).toBe(first?.version);
    expect((gateOnly?.config as { phoneScoreGate?: number }).phoneScoreGate).toBe(70);
    const changed = await setWorkspaceIcp(db, workspaceId, { industries: ["Software", "Fintech"] });
    expect(changed?.version).toBe((first?.version ?? 0) + 1);
  });
});
