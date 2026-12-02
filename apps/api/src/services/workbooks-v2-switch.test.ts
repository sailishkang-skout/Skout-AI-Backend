import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { loadEnv } from "../config/env.js";
import { wouldStrandOldWorkbooks } from "./workbooks-v2-switch.js";

const base = loadEnv();

describe.skipIf(!base.DATABASE_URL)("switching Workbooks V2 on where new runs can't start", () => {
  it("would strand only a workspace that has old workbooks, and only without credit reservations", async () => {
    const { db, sql } = createDb(base.DATABASE_URL!);
    const [workspace] = await db.insert(schema.workspaces).values({ name: "Strand test", slug: `strand-${randomUUID()}` }).returning();
    const id = workspace!.id;
    try {
      expect(await wouldStrandOldWorkbooks(db, id, "production")).toBe(false);
      await db.insert(schema.enrichmentWorkbooks).values({ workspaceId: id, name: "Old", fields: ["email"] });
      expect(await wouldStrandOldWorkbooks(db, id, "production")).toBe(true);
      expect(await wouldStrandOldWorkbooks(db, id, "test")).toBe(false);
    } finally {
      await db.delete(schema.workspaces).where(eq(schema.workspaces.id, id));
      await sql.end();
    }
  });
});
