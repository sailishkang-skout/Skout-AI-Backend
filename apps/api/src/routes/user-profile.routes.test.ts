import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { createDb, schema } from "@skout/db";
import { userRoutes } from "./user.routes.js";

const url = process.env.DATABASE_URL;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const png = `data:image/png;base64,${PNG}`;

describe.skipIf(!url)("profile routes", () => {
  const me = randomUUID();
  const other = randomUUID();
  const { db, sql } = createDb(url ?? "");
  const app = Fastify();
  let caller: string | undefined = me;

  beforeAll(async () => {
    await db.insert(schema.users).values([
      { id: me, email: `me-${me}@example.test`, fullName: "Old Name", phone: "+14155550100" },
      { id: other, email: `other-${other}@example.test`, fullName: "Other Person" },
    ]);
    app.decorate("db", db as never);
    app.decorateRequest("userId", undefined as never);
    app.addHook("onRequest", async (request) => {
      (request as { userId?: string }).userId = caller;
    });
    await app.register(userRoutes);
  });
  afterAll(async () => {
    await app.close();
    await db.delete(schema.users).where(inArray(schema.users.id, [me, other]));
    await sql.end();
  });

  const patch = (payload: Record<string, unknown>) => app.inject({ method: "PATCH", url: "/me", payload });
  const profile = async () => (await app.inject({ method: "GET", url: "/me/profile" })).json().data;

  it("changes only the fields sent, and only for the caller", async () => {
    expect((await patch({ fullName: "  New   Name " })).json().data).toEqual({ fullName: "New Name", phone: "+14155550100" });
    expect((await patch({ phone: "" })).json().data).toEqual({ fullName: "New Name", phone: null });
    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, other));
    expect(row?.fullName).toBe("Other Person");
  });

  it("rejects unusable names, phones and empty updates", async () => {
    for (const body of [{ fullName: " " }, { fullName: "x".repeat(121) }, { fullName: "a\u0000b" }, { phone: "12345" }, {}]) {
      expect((await patch(body)).statusCode).toBe(400);
    }
  });

  it("saves, replaces and removes a photo", async () => {
    expect((await profile()).avatarUrl).toBeNull();
    expect((await app.inject({ method: "PUT", url: "/me/avatar", payload: { image: png } })).statusCode).toBe(200);
    expect((await app.inject({ method: "PUT", url: "/me/avatar", payload: { image: png } })).statusCode).toBe(200);
    expect((await profile()).avatarUrl).toBe(png);
    caller = other;
    expect((await profile()).avatarUrl).toBeNull();
    caller = me;
    expect((await app.inject({ method: "DELETE", url: "/me/avatar" })).statusCode).toBe(204);
    expect((await profile()).avatarUrl).toBeNull();
  });

  it("refuses SVG, mislabelled, oversized and non-image uploads", async () => {
    const b64 = (v: string) => Buffer.from(v).toString("base64");
    for (const image of [
      `data:image/svg+xml;base64,${b64("<svg onload=alert(1)>")}`,
      `data:image/png;base64,${b64("<html><script>alert(1)</script></html>")}`,
      `data:image/jpeg;base64,${PNG}`,
      `data:image/png;base64,${Buffer.alloc(250 * 1024, 1).toString("base64")}`,
      "https://example.com/a.png",
      42,
      undefined,
    ]) {
      expect((await app.inject({ method: "PUT", url: "/me/avatar", payload: { image } })).statusCode).toBe(400);
    }
  });

  it("requires a signed-in user everywhere", async () => {
    caller = undefined;
    const calls = [
      app.inject({ method: "GET", url: "/me/profile" }),
      patch({ fullName: "X" }),
      app.inject({ method: "PUT", url: "/me/avatar", payload: { image: png } }),
      app.inject({ method: "DELETE", url: "/me/avatar" }),
    ];
    for (const res of await Promise.all(calls)) expect(res.statusCode).toBe(401);
    caller = me;
  });
});
