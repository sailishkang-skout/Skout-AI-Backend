import { afterAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { decryptApiKeyCopy, encryptApiKeyCopy, keyEncryptionProblem, keyEncryptionRing, storedCopyVersion } from "./key-encryption.js";
import { reencryptApiKeyCopies } from "../scripts/reencrypt-api-key-copies.js";
import { createPublicApiKey } from "../services/public-api-keys.service.js";
import { TEST_IP_ALLOWLIST } from "../test/sign-live-requests.js";

const key = () => randomBytes(32).toString("base64");
const PEPPER = randomBytes(32).toString("base64");

describe("API key encryption key (F-6, review 2026-12-03)", () => {
  it("needs 32 random bytes of its own: not missing, not malformed, not the pepper", () => {
    expect(keyEncryptionProblem({})).toMatch(/missing/);
    expect(keyEncryptionProblem({ API_KEY_ENCRYPTION_KEY: "short" })).toMatch(/32 random bytes/);
    expect(keyEncryptionProblem({ API_KEY_ENCRYPTION_KEY: randomBytes(16).toString("base64") })).toMatch(/32 random bytes/);
    expect(keyEncryptionProblem({ API_KEY_ENCRYPTION_KEY: PEPPER, API_KEY_PEPPER: PEPPER })).toMatch(/not be the same as API_KEY_PEPPER/);
    expect(keyEncryptionProblem({ API_KEY_ENCRYPTION_KEY: key(), API_KEY_ENCRYPTION_KEY_VERSION: "0" })).toMatch(/VERSION/);
    const k = key();
    expect(keyEncryptionProblem({ API_KEY_ENCRYPTION_KEY: k, API_KEY_ENCRYPTION_KEY_PREVIOUS: `1:${key()}` })).toMatch(/another version/);
    expect(keyEncryptionProblem({ API_KEY_ENCRYPTION_KEY: k, API_KEY_ENCRYPTION_KEY_PREVIOUS: "garbage" })).toMatch(/PREVIOUS/);
    expect(keyEncryptionProblem({ API_KEY_ENCRYPTION_KEY: k, API_KEY_PEPPER: PEPPER })).toBeNull();
  });

  it("stores the version with each copy, and opens copies of the previous key during a rotation", () => {
    const k1 = key();
    const k2 = key();
    const v1 = keyEncryptionRing({ API_KEY_ENCRYPTION_KEY: k1 })!;
    const copy = encryptApiKeyCopy("sk_live_0123456789ab_secret", v1);
    expect(storedCopyVersion(copy)).toBe(1);
    expect(copy).not.toContain("secret");
    expect(decryptApiKeyCopy(copy, v1)).toBe("sk_live_0123456789ab_secret");

    const rotating = keyEncryptionRing({ API_KEY_ENCRYPTION_KEY: k2, API_KEY_ENCRYPTION_KEY_VERSION: 2, API_KEY_ENCRYPTION_KEY_PREVIOUS: `1:${k1}` })!;
    expect(decryptApiKeyCopy(copy, rotating)).toBe("sk_live_0123456789ab_secret");
    expect(storedCopyVersion(encryptApiKeyCopy("x", rotating))).toBe(2);

    const retired = keyEncryptionRing({ API_KEY_ENCRYPTION_KEY: k2, API_KEY_ENCRYPTION_KEY_VERSION: 2 })!;
    expect(decryptApiKeyCopy(copy, retired)).toBeNull();
    // A copy relabelled with another version, or tampered with, doesn't open.
    expect(decryptApiKeyCopy(copy.replace(/^k1:/, "k2:"), rotating)).toBeNull();
    expect(decryptApiKeyCopy(copy.slice(0, -2) + "AA", v1)).toBeNull();
  });
});

const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe("re-encrypting stored copies on rotation (runbook 7)", () => {
  const { db, sql } = createDb(url as string);
  const ws = randomUUID();
  let userId = "";
  afterAll(async () => {
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId));
    await sql.end();
  });

  it("moves every copy to the new key version, and the keys still open", async () => {
    await db.insert(schema.workspaces).values({ id: ws, name: "rotate", slug: `rotate-${ws}` });
    const [u] = await db.insert(schema.users).values({ email: `rotate-${ws.slice(0, 8)}@test.com`, isActive: true }).returning();
    userId = u!.id;
    await db.insert(schema.workspaceMembers).values({ workspaceId: ws, userId, role: "owner" });
    await db.insert(schema.workspaceApiSettings).values({ workspaceId: ws, addonEnabled: true });
    const k1 = key();
    const k2 = key();
    const v1 = keyEncryptionRing({ API_KEY_ENCRYPTION_KEY: k1 })!;
    const cfg = { pepper: PEPPER, maxActiveKeys: 10, encryption: v1 };
    const made = await createPublicApiKey(db, cfg, { workspaceId: ws, userId }, { ipAllowlist: TEST_IP_ALLOWLIST, name: "a", type: "test", scopes: ["search:read"] });

    const rotating = keyEncryptionRing({ API_KEY_ENCRYPTION_KEY: k2, API_KEY_ENCRYPTION_KEY_VERSION: 2, API_KEY_ENCRYPTION_KEY_PREVIOUS: `1:${k1}` })!;
    const dry = await reencryptApiKeyCopies(db, rotating, false);
    expect(dry.stale).toBeGreaterThanOrEqual(1);
    expect(dry.reencrypted).toBe(0);

    await reencryptApiKeyCopies(db, rotating, true);
    const [row] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, made.id));
    expect(storedCopyVersion(row!.signingKeyEnc)).toBe(2);
    const retired = keyEncryptionRing({ API_KEY_ENCRYPTION_KEY: k2, API_KEY_ENCRYPTION_KEY_VERSION: 2 })!;
    expect(decryptApiKeyCopy(row!.signingKeyEnc, retired)).toBe(made.key);
  });
});
