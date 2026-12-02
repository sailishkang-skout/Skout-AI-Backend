import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { DbStore } from "./db-store.js";

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("DbStore.listJobs", () => {
  const workspaceId = randomUUID();
  const otherWorkspaceId = randomUUID();
  const { db, sql } = createDb(url ?? "");
  let queries = 0;
  // Counts SELECTs so a return to per-job lookups fails here rather than in production.
  const counted = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "select") queries += 1;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const store = new DbStore(counted);
  const day = (n: number) => new Date(Date.now() - n * 86_400_000);

  beforeAll(async () => {
    for (const id of [workspaceId, otherWorkspaceId]) {
      await db.insert(schema.workspaces).values({ id, name: "List jobs test", slug: `list-jobs-${id}` });
    }
    for (let i = 0; i < 12; i += 1) {
      const [job] = await db
        .insert(schema.enrichmentJobs)
        .values({ workspaceId, prospectId: `p-${i}`, status: "completed", kind: "contact_waterfall", queuedAt: day(i) })
        .returning({ id: schema.enrichmentJobs.id });
      await db.insert(schema.enrichmentResults).values({
        enrichmentJobId: job.id, workspaceId, prospectId: `p-${i}`, fieldName: "email",
        fieldValue: `p${i}@example.com`, sourceProvider: "test", isPrimary: true,
      });
      await db.insert(schema.enrichmentAttempts).values(
        [2, 1].map((attemptOrder) => ({
          enrichmentJobId: job.id, workspaceId, attemptOrder, provider: `provider-${attemptOrder}`, operation: "find", status: "success",
        }))
      );
    }
    await db.insert(schema.enrichmentJobs).values({ workspaceId: otherWorkspaceId, prospectId: "x", status: "completed", kind: "contact_waterfall" });
  });

  afterAll(async () => {
    for (const id of [workspaceId, otherWorkspaceId]) await db.delete(schema.workspaces).where(eq(schema.workspaces.id, id));
    await sql.end();
  });

  it("returns every job newest first with its own results and ordered attempts, in three queries", async () => {
    queries = 0;
    const jobs = await store.listJobs(workspaceId);
    expect(queries).toBe(3);
    expect(jobs.map((j) => j.prospectId)).toEqual(Array.from({ length: 12 }, (_, i) => `p-${i}`));
    for (const [i, job] of jobs.entries()) {
      expect(job.results.map((r) => r.value)).toEqual([`p${i}@example.com`]);
      expect(job.attempts?.map((a) => a.order)).toEqual([1, 2]);
    }
  });

  it("applies limit and since, and skips details when asked", async () => {
    queries = 0;
    const newest = await store.listJobs(workspaceId, { limit: 5, withoutDetails: true });
    expect(queries).toBe(1);
    expect(newest.map((j) => j.prospectId)).toEqual(["p-0", "p-1", "p-2", "p-3", "p-4"]);
    expect(newest.every((j) => j.results.length === 0 && (j.attempts ?? []).length === 0)).toBe(true);
    expect(await store.listJobs(workspaceId, { since: day(3.5) })).toHaveLength(4);
  });

  it("returns nothing for a workspace without jobs", async () => {
    expect(await store.listJobs(randomUUID())).toEqual([]);
  });
});
