import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { schema } from "@skout/db";
import { getMemberPermissions } from "@skout/auth";
import { errorResponse } from "../utils/http.js";
import { parseAvatarDataUrl } from "../utils/avatar-image.js";

const PHONE_RE = /^\+[1-9]\d{6,14}$/;

export async function userRoutes(app: FastifyInstance) {
  app.get("/me", async (request, reply) => {
    let phone: string | null = null;
    let permissions: string[] = [];
    if (app.db && request.userId) {
      const [row] = await app.db
        .select({ phone: schema.users.phone })
        .from(schema.users)
        .where(eq(schema.users.id, request.userId))
        .limit(1);
      phone = row?.phone ?? null;
      if (request.workspaceId) {
        permissions = await getMemberPermissions(app.db, request.workspaceId, request.userId);
      }
    }
    return reply.send({
      userId: request.userId,
      email: request.userEmail,
      workspaceId: request.workspaceId,
      role: request.role,
      permissions,
      phone,
    });
  });

  /** Everything the profile page shows. Separate from GET /me, which every page polls. */
  app.get("/me/profile", async (request, reply) => {
    if (!request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database not available", 503));
    const [row] = await app.db
      .select({
        email: schema.users.email,
        fullName: schema.users.fullName,
        phone: schema.users.phone,
        createdAt: schema.users.createdAt,
        avatarMime: schema.userAvatars.mimeType,
        avatarImage: schema.userAvatars.image,
        credentialUserId: schema.userCredentials.userId,
      })
      .from(schema.users)
      .leftJoin(schema.userAvatars, eq(schema.userAvatars.userId, schema.users.id))
      .leftJoin(schema.userCredentials, eq(schema.userCredentials.userId, schema.users.id))
      .where(eq(schema.users.id, request.userId))
      .limit(1);
    if (!row) return reply.code(404).send(errorResponse("User not found", 404));
    return reply.send({
      data: {
        email: row.email,
        fullName: row.fullName,
        phone: row.phone,
        role: request.role ?? null,
        memberSince: row.createdAt.toISOString(),
        avatarUrl: row.avatarImage ? `data:${row.avatarMime};base64,${row.avatarImage}` : null,
        hasPassword: row.credentialUserId !== null,
      },
    });
  });

  // PATCH /me — the signed-in user's own name and R20.2 click-to-call phone. Only fields that are
  // sent are changed.
  app.patch<{ Body: { phone?: string | null; fullName?: string } }>("/me", async (request, reply) => {
    if (!request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(500).send(errorResponse("Database not available", 500));

    const { phone, fullName } = request.body ?? {};
    const changes: { phone?: string | null; fullName?: string } = {};
    if (phone !== undefined) {
      if (phone !== null && (typeof phone !== "string" || (phone.trim() !== "" && !PHONE_RE.test(phone.trim())))) {
        return reply.code(400).send(errorResponse("phone must be E.164 format, e.g. +14155551234", 400));
      }
      changes.phone = phone?.trim() || null;
    }
    if (fullName !== undefined) {
      const name = typeof fullName === "string" ? fullName.trim().replace(/\s+/g, " ") : "";
      // Control characters would end up in emails and exports that print the name.
      if (!name || name.length > 120 || /\p{Cc}/u.test(name)) {
        return reply.code(400).send(errorResponse("Enter a name of up to 120 characters", 400));
      }
      changes.fullName = name;
    }
    if (Object.keys(changes).length === 0) return reply.code(400).send(errorResponse("Nothing to update", 400));

    const [row] = await app.db
      .update(schema.users)
      .set({ ...changes, updatedAt: new Date() })
      .where(eq(schema.users.id, request.userId))
      .returning({ phone: schema.users.phone, fullName: schema.users.fullName });
    if (!row) return reply.code(404).send(errorResponse("User not found", 404));
    return reply.send({ data: row });
  });

  app.put<{ Body: { image?: unknown } }>(
    "/me/avatar",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
      if (!app.db) return reply.code(503).send(errorResponse("Database not available", 503));
      const parsed = parseAvatarDataUrl(request.body?.image);
      if (!parsed.ok) return reply.code(400).send(errorResponse(parsed.error, 400));
      const values = { mimeType: parsed.mimeType, image: parsed.base64, updatedAt: new Date() };
      await app.db
        .insert(schema.userAvatars)
        .values({ userId: request.userId, ...values })
        .onConflictDoUpdate({ target: schema.userAvatars.userId, set: values });
      return reply.send({ data: { avatarUrl: `data:${parsed.mimeType};base64,${parsed.base64}` } });
    }
  );

  app.delete("/me/avatar", async (request, reply) => {
    if (!request.userId) return reply.code(401).send(errorResponse("Unauthorized", 401));
    if (!app.db) return reply.code(503).send(errorResponse("Database not available", 503));
    await app.db.delete(schema.userAvatars).where(eq(schema.userAvatars.userId, request.userId));
    return reply.code(204).send(null);
  });
}
