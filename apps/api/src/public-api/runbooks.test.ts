import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq, sql as dsql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  postCreditTransaction,
  reconcileCreditLedger,
  schema,
} from "@skout/db";
import { commit, reserve } from "../services/api-credits.service.js";
import {
  createPublicApiKey,
  verifyPublicApiKey,
} from "../services/public-api-keys.service.js";
import { publicRequestId } from "./errors.js";
import { createPublicIdCodec, publicIdSecret } from "./ids.js";
import { TEST_IP_ALLOWLIST } from "../test/sign-live-requests.js";

/**
 * PAPI-113: runbooks 3 (rotate the pepper) and 4 (billing dispute) in docs/runbooks/public-api.md,
 * tried step by step on a real, migrated Postgres. The SQL is read from the runbook itself.
 */
const RUNBOOK = readFileSync(
  new URL("../../../../docs/runbooks/public-api.md", import.meta.url),
  "utf8",
);
const sqlBlock = (from: string) => {
  const part = RUNBOOK.slice(RUNBOOK.indexOf(from));
  return part
    .slice(
      part.indexOf("```sql") + 6,
      part.indexOf("```", part.indexOf("```sql") + 6),
    )
    .trim();
};

const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("public API runbooks (PAPI-113, Postgres)", () => {
  const { db, sql } = createDb(url as string);
  let ws = "";
  let userId = "";

  beforeAll(async () => {
    ws = randomUUID();
    await db
      .insert(schema.workspaces)
      .values({ id: ws, name: "PAPI-113", slug: `papi113-${ws}` });
    const [u] = await db
      .insert(schema.users)
      .values({ email: `papi113-${ws.slice(0, 8)}@test.com`, isActive: true })
      .returning();
    userId = u!.id;
    await db
      .insert(schema.workspaceMembers)
      .values({ workspaceId: ws, userId, role: "owner" });
    await db
      .insert(schema.workspaceApiSettings)
      .values({
        workspaceId: ws,
        addonEnabled: true,
        liveAccessForTrial: true,
      });
  });

  afterAll(async () => {
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await sql.end();
  });

  describe("3. rotate the pepper", () => {
    const oldPepper = randomBytes(32).toString("base64");
    const newPepper = randomBytes(32).toString("base64");

    it("breaks every existing key, and new keys work with the new pepper", async () => {
      const old = await createPublicApiKey(
        db,
        { pepper: oldPepper, maxActiveKeys: 50 },
        { workspaceId: ws, userId },
        { ipAllowlist: TEST_IP_ALLOWLIST, name: "before", type: "live", scopes: ["search:read"] },
      );
      expect(
        (
          await verifyPublicApiKey(
            db,
            { pepper: oldPepper, maxActiveKeys: 50 },
            old.key,
          )
        ).ok,
      ).toBe(true);
      // Step 4: every instance now runs with the new pepper.
      expect(
        await verifyPublicApiKey(
          db,
          { pepper: newPepper, maxActiveKeys: 50 },
          old.key,
        ),
      ).toEqual({ ok: false, error: "authentication_failed", keyFound: true });
      const fresh = await createPublicApiKey(
        db,
        { pepper: newPepper, maxActiveKeys: 50 },
        { workspaceId: ws, userId },
        { ipAllowlist: TEST_IP_ALLOWLIST, name: "after", type: "live", scopes: ["search:read"] },
      );
      expect(
        (
          await verifyPublicApiKey(
            db,
            { pepper: newPepper, maxActiveKeys: 50 },
            fresh.key,
          )
        ).ok,
      ).toBe(true);
      // Undo: the old value back makes the old key work again, and the new one stop.
      expect(
        (
          await verifyPublicApiKey(
            db,
            { pepper: oldPepper, maxActiveKeys: 50 },
            old.key,
          )
        ).ok,
      ).toBe(true);
      expect(
        (
          await verifyPublicApiKey(
            db,
            { pepper: oldPepper, maxActiveKeys: 50 },
            fresh.key,
          )
        ).ok,
      ).toBe(false);
    });

    it("changes every public id unless PUBLIC_API_ID_SECRET is set (step 1)", () => {
      const internal = randomUUID();
      const id = (cfg: {
        PUBLIC_API_ID_SECRET?: string;
        API_KEY_PEPPER?: string;
      }) =>
        createPublicIdCodec(publicIdSecret(cfg)!).encode("person", internal);
      expect(id({ API_KEY_PEPPER: newPepper })).not.toBe(
        id({ API_KEY_PEPPER: oldPepper }),
      );
      const stable = randomBytes(32).toString("base64");
      expect(
        id({ PUBLIC_API_ID_SECRET: stable, API_KEY_PEPPER: newPepper }),
      ).toBe(id({ PUBLIC_API_ID_SECRET: stable, API_KEY_PEPPER: oldPepper }));
    });
  });

  describe("4. handle a billing dispute", () => {
    it("finds a disputed request from the id the customer has, corrects it, and reconciles clean", async () => {
      const key = await createPublicApiKey(
        db,
        { pepper: randomBytes(32).toString("base64"), maxActiveKeys: 50 },
        { workspaceId: ws, userId },
        { ipAllowlist: TEST_IP_ALLOWLIST, name: "billing", type: "live", scopes: ["search:read"] },
      );
      await postCreditTransaction(db, {
        workspaceId: ws,
        amount: 50,
        kind: "purchase",
        action: "test",
      });

      // A charged request, as the pipeline records it.
      const internalId = randomUUID();
      const hold = await reserve(db, {
        workspaceId: ws,
        apiKeyId: key.id,
        requestId: internalId,
        max: 3,
      });
      await commit(db, hold.holdId, 3, "contacts.email_find");
      await db.insert(schema.apiRequestLog).values({
        requestId: internalId,
        workspaceId: ws,
        apiKeyId: key.id,
        method: "POST",
        endpoint: "/contacts/email/find",
        statusCode: 200,
        creditsCharged: 3,
        priceApplied: { "contacts.email_find": 3 },
        latencyMs: 40,
        ip: "203.0.113.5",
      });

      // Steps 1 and 2: the customer quotes the id from their response; the runbook's own SQL finds both rows.
      const customerId = publicRequestId(internalId);
      expect(customerId).toMatch(/^req_[0-9a-f]{32}$/);
      const run = async (text: string) =>
        (await sql.unsafe(
          text
            .replaceAll("<workspace>", ws)
            .replaceAll("<req_...>", customerId),
        )) as Record<string, unknown>[];
      const blocks = sqlBlock("## 4. Handle a billing dispute")
        .split(/;\s*\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      expect(blocks).toHaveLength(2);
      const [logged] = await run(blocks[0]!);
      expect(logged).toMatchObject({
        endpoint: "/contacts/email/find",
        status_code: 200,
        credits_charged: 3,
        price_applied: { "contacts.email_find": 3 },
      });
      const charges = await run(blocks[1]!);
      expect(charges).toEqual([
        expect.objectContaining({
          kind: "consume",
          amount: -3,
          action: "api.contacts.email_find",
        }),
      ]);

      // Step 4: give the credits back as the CustomerOps credits route does.
      const corrected = await postCreditTransaction(db, {
        workspaceId: ws,
        amount: 3,
        kind: "grant",
        action: "admin_topup",
        reason: `Billing dispute ${customerId}`,
        actor: { type: "user", id: userId },
        idempotencyKey: `cops-access-credits:${randomUUID()}`,
      });
      expect(corrected.balance).toBe(50);

      // Check: the next reconciliation finds nothing wrong for this workspace.
      const report = await reconcileCreditLedger(db, {
        record: false,
        triggeredBy: "test",
      });
      expect(report.mismatches.filter((m) => m.workspace_id === ws)).toEqual(
        [],
      );
      expect(report.apiMismatches.filter((m) => m.workspace_id === ws)).toEqual(
        [],
      );

      // Step 5: the ledger refuses edits.
      await expect(
        db.execute(
          dsql`update credit_transactions set amount = 0 where workspace_id = ${ws}`,
        ),
      ).rejects.toThrow();
    });
  });
});
