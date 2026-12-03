import { afterAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { DsarService } from "./dsar.service.js";
import { createDb, maintainPublicApiTables, postCreditTransaction, schema } from "@skout/db";
import { availableCredits } from "./api-credits.service.js";
import { cachedDatumCount, deliverBillableDatum, eraseFromApiRecords, forgetSubject } from "./api-datum-cache.service.js";
import { createPublicIdCodec } from "../public-api/ids.js";

/** PAPI-034 against a real, migrated Postgres: the 30-day "same datum, no charge" rule. */
const url = process.env.COPS_TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const DAY = 86_400_000;

maybe("30-day cache-hit rule (PAPI-034, CRED-4)", () => {
  const { db, sql } = createDb(url as string);
  const created: string[] = [];

  async function setup() {
    const ws = randomUUID();
    await db.insert(schema.workspaces).values({ id: ws, name: "PAPI-034", slug: `papi034-${ws}` });
    created.push(ws);
    const [key] = await db
      .insert(schema.apiKeys)
      .values({ workspaceId: ws, name: "k", type: "live", prefix: randomBytes(6).toString("hex"), keyHmac: "h", expiresAt: new Date(Date.now() + 30 * DAY) })
      .returning();
    await postCreditTransaction(db, { workspaceId: ws, amount: 100, kind: "purchase", action: "test" });
    return { ws, keyId: key!.id };
  }
  const charges = (ws: string) =>
    db.select().from(schema.creditTransactions).where(and(eq(schema.creditTransactions.workspaceId, ws), eq(schema.creditTransactions.kind, "consume")));

  afterAll(async () => {
    for (const ws of created) await db.delete(schema.workspaces).where(eq(schema.workspaces.id, ws));
    await sql.end();
  });

  it("charges a second email find for the same person 0 and returns the same email", async () => {
    const { ws, keyId } = await setup();
    let providerCalls = 0;
    const find = (requestId: string, now?: Date) =>
      deliverBillableDatum(
        db,
        {
          workspaceId: ws,
          apiKeyId: keyId,
          requestId,
          subjectKey: "person:ada-lovelace",
          type: "email",
          operation: "contacts.email_find",
          price: 1,
          fetch: async () => {
            providerCalls++;
            return { email: `ada${providerCalls}@example.com`, status: "valid" };
          },
        },
        now
      );

    const first = await find("req_1");
    expect(first).toEqual({ value: { email: "ada1@example.com", status: "valid" }, charged: 1, cacheHit: false });
    const second = await find("req_2");
    expect(second).toEqual({ value: { email: "ada1@example.com", status: "valid" }, charged: 0, cacheHit: true });
    expect(providerCalls).toBe(1);
    expect(await charges(ws)).toHaveLength(1);
    expect((await availableCredits(db, ws)).balance).toBe(99);

    // Free repeats don't extend the window: 31 days after the charged delivery it's charged again.
    expect((await find("req_3", new Date(Date.now() + 29 * DAY))).charged).toBe(0);
    const later = await find("req_4", new Date(Date.now() + 31 * DAY));
    expect(later).toMatchObject({ charged: 1, cacheHit: false, value: { email: "ada2@example.com" } });
  });

  it("is per workspace, per subject and per datum type", async () => {
    const a = await setup();
    const b = await setup();
    const get = (w: { ws: string; keyId: string }, subjectKey: string, type: "email" | "phone") =>
      deliverBillableDatum(db, {
        workspaceId: w.ws,
        apiKeyId: w.keyId,
        requestId: randomUUID(),
        subjectKey,
        type,
        operation: type === "email" ? "contacts.email_find" : "contacts.phone_find",
        price: type === "email" ? 1 : 10,
        fetch: async () => ({ v: `${subjectKey}:${type}` }),
      });
    expect((await get(a, "person:1", "email")).charged).toBe(1);
    expect((await get(b, "person:1", "email")).charged).toBe(1); // another workspace pays
    expect((await get(a, "person:2", "email")).charged).toBe(1); // another person
    expect((await get(a, "person:1", "phone")).charged).toBe(10); // another datum type
    expect((await get(a, "person:1", "email")).charged).toBe(0);
  });

  it("charges nothing and caches nothing when the datum isn't found or the provider fails", async () => {
    const { ws, keyId } = await setup();
    const base = { workspaceId: ws, apiKeyId: keyId, subjectKey: "person:ghost", type: "phone" as const, operation: "contacts.phone_find" as const, price: 10 };
    expect(await deliverBillableDatum(db, { ...base, requestId: "r1", fetch: async () => null })).toEqual({ value: null, charged: 0, cacheHit: false });
    await expect(deliverBillableDatum(db, { ...base, requestId: "r2", fetch: async () => Promise.reject(new Error("provider down")) })).rejects.toThrow("provider down");
    expect(await charges(ws)).toHaveLength(0);
    expect(await availableCredits(db, ws)).toEqual({ balance: 100, held: 0, available: 100 });
    expect(await cachedDatumCount(db, ws)).toBe(0);
  });

  it("forgets a subject everywhere on DSAR, and the maintenance job purges expired rows", async () => {
    const a = await setup();
    const b = await setup();
    for (const w of [a, b]) {
      await deliverBillableDatum(db, { workspaceId: w.ws, apiKeyId: w.keyId, requestId: randomUUID(), subjectKey: "person:dsar", type: "email", operation: "contacts.email_find", price: 1, fetch: async () => ({ e: "x@y.z" }) });
    }
    expect(await forgetSubject(db, "person:dsar")).toBe(2);
    expect(await cachedDatumCount(db, a.ws)).toBe(0);

    await deliverBillableDatum(db, { workspaceId: a.ws, apiKeyId: a.keyId, requestId: randomUUID(), subjectKey: "company:acme", type: "company", operation: "companies.lookup", price: 1, fetch: async () => ({ name: "Acme" }) });
    const r = await maintainPublicApiTables(db, new Date(Date.now() + 31 * DAY));
    expect(r.datumCachePurged).toBeGreaterThanOrEqual(1);
    expect(await cachedDatumCount(db, a.ws)).toBe(0);
  });

  it("completing an erasure request removes the person from every workspace's API cache and saved responses (PRD §9.6)", async () => {
    const secret = randomBytes(32).toString("base64");
    const before = process.env.PUBLIC_API_ID_SECRET;
    process.env.PUBLIC_API_ID_SECRET = secret;
    const personId = createPublicIdCodec(secret).encode("person", "p-dsar");
    const a = await setup();
    const b = await setup();
    const email = `dsar-${randomUUID().slice(0, 8)}@acme.test`;
    const other = `x${email}`;
    const put = (ws: string, subjectKey: string, datumType: string, value: unknown) =>
      db.insert(schema.apiDatumCache).values({ workspaceId: ws, subjectKey, datumType, value });
    for (const w of [a, b]) {
      await put(w.ws, "person:p-dsar", "email", { email: email.toUpperCase() });
      await put(w.ws, "person:p-dsar", "phone", { phone: "+10000000000" });
      await put(w.ws, "person:p-other", "email", { email: other });
      await put(w.ws, "search:abc:1", "search_page", { people: [] });
      await put(w.ws, "search:named:1", "search_page", { people: [{ id: personId, full_name: "Dee Ess" }] });
      await put(w.ws, "company:acme.test", "company", { name: "Acme" });
      for (const [key, e] of [["named", email], ["unrelated", other]] as const)
        await db.insert(schema.apiIdempotency).values({ workspaceId: w.ws, key, requestHash: "h", response: { data: { email: e } }, statusCode: 200 });
    }
    // Batch jobs in the other workspace: a finished one naming the person among others, and one still running.
    const job = (status: string) =>
      db
        .insert(schema.apiJobs)
        .values({
          workspaceId: b.ws,
          requestId: randomUUID(),
          operation: "emails.verify",
          status,
          totalItems: 2,
          input: { items: [email, other], pricePerItem: 1 },
          results: [
            { email, status: "valid" },
            { email: other, status: "valid" },
          ],
        })
        .returning({ id: schema.apiJobs.id });
    const [finished] = await job("completed");
    const [running] = await job("running");
    const [user] = await db.insert(schema.users).values({ email: `actor-${randomUUID()}@test.com` }).returning();
    const [request] = await db
      .insert(schema.dataSubjectRequests)
      .values({ workspaceId: a.ws, requestType: "erasure", subjectEmail: email, subjectType: "contact", subjectId: "p-dsar", status: "received", fulfillmentMode: "manual" })
      .returning();
    try {
      await new DsarService(db).updateStatus(a.ws, request!.id, "completed", undefined, { userId: user!.id, requestId: randomUUID(), storage: null });
    } finally {
      if (before === undefined) delete process.env.PUBLIC_API_ID_SECRET;
      else process.env.PUBLIC_API_ID_SECRET = before;
    }

    const left = async (ws: string) => {
      const cache = await db.select({ k: schema.apiDatumCache.subjectKey }).from(schema.apiDatumCache).where(eq(schema.apiDatumCache.workspaceId, ws));
      const saved = await db.select({ k: schema.apiIdempotency.key }).from(schema.apiIdempotency).where(eq(schema.apiIdempotency.workspaceId, ws));
      return [...cache, ...saved].map((r) => r.k).sort();
    };
    expect(await left(a.ws)).toEqual(["company:acme.test", "person:p-other", "unrelated"]);
    // The request covers the person, so another customer's copies go too. Their unrelated search pages stay.
    expect(await left(b.ws)).toEqual(["company:acme.test", "person:p-other", "search:abc:1", "unrelated"]);
    const jobRow = async (id: string) => (await db.select().from(schema.apiJobs).where(eq(schema.apiJobs.id, id)))[0]!;
    const done = await jobRow(finished!.id);
    expect(done.input).toEqual({ items: [null, other], pricePerItem: 1 });
    expect(done.results).toEqual([
      { email: null, status: null, error: "erased" },
      { email: other, status: "valid" },
    ]);
    // A running job writes its results again on its next step, so it is left alone.
    expect((await jobRow(running!.id)).input).toEqual({ items: [email, other], pricePerItem: 1 });
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, a.ws));
    await db.delete(schema.users).where(eq(schema.users.id, user!.id));
  });

  it("deleting a person from one workspace leaves other workspaces' records alone", async () => {
    const a = await setup();
    const b = await setup();
    const email = `del-${randomUUID().slice(0, 8)}@acme.test`;
    for (const w of [a, b]) {
      await db.insert(schema.apiDatumCache).values({ workspaceId: w.ws, subjectKey: "person:p-del", datumType: "email", value: { email } });
      await db.insert(schema.apiIdempotency).values({ workspaceId: w.ws, key: "named", requestHash: "h", response: { data: { email } }, statusCode: 200 });
    }
    expect(await eraseFromApiRecords(db, a.ws, { emails: [email], prospectIds: ["p-del"], linkedinKeys: [] }, { ids: null })).toBe(2);
    expect(await cachedDatumCount(db, a.ws)).toBe(0);
    expect(await cachedDatumCount(db, b.ws)).toBe(1);
    const saved = await db.select().from(schema.apiIdempotency).where(eq(schema.apiIdempotency.workspaceId, b.ws));
    expect(saved).toHaveLength(1);
  });

  it("does nothing for a person nothing is known about", async () => {
    const a = await setup();
    expect(await eraseFromApiRecords(db, a.ws, { emails: [], prospectIds: [], linkedinKeys: [] })).toBe(0);
  });
});
