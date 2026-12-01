import type { FastifyInstance, FastifyRequest } from "fastify";
import { assertPermission } from "@skout/auth";
import { getIntegrationMeta, isIntegrationProviderId } from "../services/integration-providers.js";
import { z } from "zod";
import { createIntegrationService } from "../services/integration.service.js";
import { importApolloSequence, listApolloSequences } from "../services/apollo-import.service.js";
import { HttpError, errorResponse, requireWorkspaceId } from "../utils/http.js";

const saveSchema = z.object({
  apiKey: z.string().min(8).max(512),
  dsn: z.string().url().optional(),
});

const testSchema = z.object({
  apiKey: z.string().min(8).max(512).optional(),
  dsn: z.string().url().optional(),
});

export async function integrationRoutes(app: FastifyInstance) {
  /**
   * Connecting, testing and removing a data provider's key is for those who manage the workspace (WB2-043): it decides
   * whose account lookups are billed to. Other integrations keep their existing access.
   */
  async function authorizeDataProvider(request: FastifyRequest, workspaceId: string, provider: string) {
    if (!app.db || !isIntegrationProviderId(provider) || getIntegrationMeta(provider).category !== "enrichment") return;
    if (!request.userId) throw new HttpError("unauthorized", 401);
    await assertPermission(app.db, workspaceId, request.userId, "workspace:manage");
  }

  app.get("/integrations", async (request, reply) => {
    const workspaceId = requireWorkspaceId(request);
    const svc = createIntegrationService(app.db, app.config);
    return reply.send(await svc.list(workspaceId));
  });

  app.put("/integrations/:provider", async (request, reply) => {
    const workspaceId = requireWorkspaceId(request);
    const { provider } = request.params as { provider: string };
    await authorizeDataProvider(request, workspaceId, provider);
    const body = saveSchema.parse(request.body ?? {});
    const svc = createIntegrationService(app.db, app.config);
    try {
      const data = await svc.save(workspaceId, provider, body.apiKey, { dsn: body.dsn }, request.userId);
      return reply.send({ data });
    } catch (err) {
      if (err instanceof HttpError) {
        return reply.status(err.statusCode).send(errorResponse(err.message, err.statusCode, err.details));
      }
      throw err;
    }
  });

  app.delete("/integrations/:provider", async (request, reply) => {
    const workspaceId = requireWorkspaceId(request);
    const { provider } = request.params as { provider: string };
    await authorizeDataProvider(request, workspaceId, provider);
    const svc = createIntegrationService(app.db, app.config);
    try {
      await svc.remove(workspaceId, provider, request.userId);
      return reply.status(204).send();
    } catch (err) {
      if (err instanceof HttpError) {
        return reply.status(err.statusCode).send(errorResponse(err.message, err.statusCode, err.details));
      }
      throw err;
    }
  });

  app.post("/integrations/:provider/test", async (request, reply) => {
    const workspaceId = requireWorkspaceId(request);
    const { provider } = request.params as { provider: string };
    await authorizeDataProvider(request, workspaceId, provider);
    const body = testSchema.parse(request.body ?? {});
    const svc = createIntegrationService(app.db, app.config);
    try {
      return reply.send(await svc.test(workspaceId, provider, body.apiKey, { dsn: body.dsn }));
    } catch (err) {
      if (err instanceof HttpError) {
        return reply.status(err.statusCode).send(errorResponse(err.message, err.statusCode, err.details));
      }
      throw err;
    }
  });

  // R22.3 — browse the workspace's Apollo sequences ("Emailer Campaigns") to import.
  app.get("/integrations/apollo/sequences", async (request, reply) => {
    const workspaceId = requireWorkspaceId(request);
    if (!app.db) return reply.status(500).send(errorResponse("Database not available", 500));
    const svc = createIntegrationService(app.db, app.config);
    const apiKey = await svc.getDecryptedProviderKey(workspaceId, "apollo");
    if (!apiKey) {
      return reply.status(422).send(errorResponse("Connect Apollo in Settings → Integrations first", 422));
    }
    try {
      const data = await listApolloSequences(apiKey);
      return reply.send({ data });
    } catch (err) {
      if (err instanceof HttpError) {
        return reply.status(err.statusCode).send(errorResponse(err.message, err.statusCode, err.details));
      }
      throw err;
    }
  });

  // R22.3 — import one Apollo sequence as a Skout draft sequence.
  app.post("/integrations/apollo/sequences/:id/import", async (request, reply) => {
    const workspaceId = requireWorkspaceId(request);
    const { id } = request.params as { id: string };
    if (!app.db) return reply.status(500).send(errorResponse("Database not available", 500));
    const svc = createIntegrationService(app.db, app.config);
    const apiKey = await svc.getDecryptedProviderKey(workspaceId, "apollo");
    if (!apiKey) {
      return reply.status(422).send(errorResponse("Connect Apollo in Settings → Integrations first", 422));
    }
    try {
      const result = await importApolloSequence(app.db, workspaceId, apiKey, id);
      return reply.code(201).send({ data: result });
    } catch (err) {
      if (err instanceof HttpError) {
        return reply.status(err.statusCode).send(errorResponse(err.message, err.statusCode, err.details));
      }
      throw err;
    }
  });
}
