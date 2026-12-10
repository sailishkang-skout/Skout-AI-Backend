import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { searchProspectsRequestSchema } from "@skout/shared";
import { getStore, InsufficientCreditsError } from "../services/enrichment/index.js";
import { getWorkspaceIcpVersion } from "../services/icp.service.js";
import { buildDetailFromSnapshot, createSearchService } from "../services/search.service.js";
import { buildEntitlementsService } from "../services/entitlements.service.js";
import {
  buildSearchCacheKey,
  createSearchCacheService,
} from "../services/search-cache.service.js";
import { mergeTranslatedFilters, translateNaturalLanguageQuery } from "../services/nl-search.service.js";
import {
  deleteRecentSearch,
  freeRerunAllowed,
  searchKeyHash,
  listRecentSearches,
  recordRecentSearch,
} from "../services/recent-searches.service.js";
import { HttpError, apiError, requireWorkspaceId } from "../utils/http.js";

/** People shown before the first search. */
const PREVIEW_SIZE = 20;
/** The default page size; a free re-run never returns (or buys from vendors) more than this. */
const FREE_RERUN_MAX_PAGE_SIZE = 25;

export async function searchRoutes(app: FastifyInstance) {
  app.post("/search/prospects", async (request, reply) => {
    const workspaceId = requireWorkspaceId(request);
    let body = searchProspectsRequestSchema.parse(request.body ?? {});
    const rawQuery = body.query;

    // 8.2 — one query model: free text is translated into the same structured SearchFilters
    // shape, merged under any filters the caller already set explicitly, rather than running
    // as a second, separate search path.
    let nlMethod: "llm" | "heuristic" | null = null;
    let nlUnverified = false;
    let queryConsumed = false;
    if (body.query && body.query.trim()) {
      // cSpell:ignore openrouter OPENROUTER
      const translation = await translateNaturalLanguageQuery(body.query, {
        openrouterApiKey: app.config.OPENROUTER_API_KEY,
      });
      nlMethod = translation.method;
      nlUnverified = translation.unverified;
      queryConsumed = translation.queryConsumed;
      body = { ...body, filters: mergeTranslatedFilters(body.filters ?? {}, translation.filters) };
      // The filters now say everything the sentence said (leftovers are in `keyword`), so the
      // raw words are not also matched as free text, which would only add noise.
      if (queryConsumed) body = { ...body, query: undefined };
    }

    app.log.info({ parsedFilters: body.filters, query: body.query, nlMethod, workspaceId }, "search parsed");

    // Hash after translation: this is what gets stored and what a re-run sends back.
    // Free text still searched after translation (empty when the filters say it all).
    const leftover = body.query?.trim() ?? "";
    const filtersHash = searchKeyHash(body.filters ?? {}, leftover);
    const userId = request.userId;
    const originalQuery = rawQuery && rawQuery.trim() ? rawQuery : null;

    const cache = createSearchCacheService(app.config);
    const cacheKey = buildSearchCacheKey(workspaceId, body);
    const cached = await cache.get(cacheKey);
    if (cached) {
      return reply.send({
        ...cached,
        cached: true,
        creditsUsed: 0,
        recentSearchFree: false,
      });
    }

    const store = getStore(app.db);
    // A free re-run covers page 1 at the default page size only: later pages and larger pages are
    // charged, or one paid search would unlock free paging and free vendor fetches.
    const freeRerun =
      !!body.recentSearchId &&
      !leftover &&
      !!userId &&
      !!app.db &&
      body.page === 1 &&
      body.pageSize <= FREE_RERUN_MAX_PAGE_SIZE
        ? await freeRerunAllowed(app.db, { workspaceId, userId, recentSearchId: body.recentSearchId, filtersHash })
        : false;
    // §5.1 Task 35 — deductCredits() itself is completely unchanged; only which number gets
    // passed to it can now vary per workspace. entitlements.service.ts's getValueOr() never
    // throws, so a lookup failure resolves to the existing global config value, never blocking
    // a search. A workspace with no "search.credit_cost" entitlement pays exactly what it did
    // before this commit.
    const entitlementsSvc = app.db ? buildEntitlementsService(app.db) : null;
    const creditCost = entitlementsSvc
      ? await entitlementsSvc.getValueOr<number>(workspaceId, "search.credit_cost", app.config.SEARCH_CREDIT_COST)
      : app.config.SEARCH_CREDIT_COST;
    try {
      if (!freeRerun) await store.deductCredits(workspaceId, creditCost, "search", cacheKey);
    } catch (err) {
      if (err instanceof InsufficientCreditsError) {
        return reply.status(402).send({
          error: "insufficient_credits",
          required: err.required,
          available: err.available,
        });
      }
      throw err;
    }

    // Handle case where db might be null (matches other route patterns)
    const svc = createSearchService(app.config, app.db || {} as any);
    let result;
    try {
      result = await svc.searchProspects(body, { workspaceId });
    } catch (err) {
      if (err instanceof HttpError) {
        return reply
          .code(err.statusCode)
          .send(apiError(err.message, err.message, err.statusCode));
      }
      throw err;
    }
    const payload = {
      results: result.results,
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
      filters: body.filters,
      // Tells the UI the typed sentence is now fully shown as filter tokens.
      queryConsumed,
      ...("source" in result && result.source ? { source: result.source } : {}),
    };

    await cache.set(cacheKey, payload);

    const creditsUsed = freeRerun ? 0 : creditCost;
    if (app.db && userId && body.page === 1) {
      try {
        await recordRecentSearch(app.db, {
          workspaceId,
          userId,
          filters: body.filters ?? {},
          queryText: originalQuery,
          resultTotal: result.total,
          charged: creditsUsed > 0,
          leftover,
        });
      } catch (err) {
        // A history write must never fail a search that was already charged.
        request.log.warn({ err }, "recent search not recorded");
      }
    }

    return reply.send({
      ...payload,
      cached: false,
      creditsUsed,
      recentSearchFree: freeRerun,
      ...(nlMethod ? { nlMethod, nlUnverified } : {}),
    });
  });

  app.get("/search/recent", async (request, reply) => {
    const workspaceId = requireWorkspaceId(request);
    if (!request.userId) return reply.code(401).send(apiError("Unauthorized", "Unauthorized", 401));
    if (!app.db) return reply.send({ items: [] });
    return reply.send({ items: await listRecentSearches(app.db, workspaceId, request.userId) });
  });

  app.delete("/search/recent/:id", async (request, reply) => {
    const workspaceId = requireWorkspaceId(request);
    if (!request.userId) return reply.code(401).send(apiError("Unauthorized", "Unauthorized", 401));
    const { id } = request.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) return reply.code(404).send();
    const deleted = app.db ? await deleteRecentSearch(app.db, workspaceId, request.userId, id) : false;
    return reply.code(deleted ? 204 : 404).send();
  });

  // What Search & Discover shows on arrival. Free, and says nothing about how many people exist.
  app.get("/search/prospects/preview", async (request, reply) => {
    requireWorkspaceId(request);
    const svc = createSearchService(app.config, app.db || ({} as any));
    try {
      return reply.send({ results: await svc.previewProspects(PREVIEW_SIZE) });
    } catch (err) {
      // The page still works without examples.
      request.log.warn({ err }, "prospect preview unavailable");
      return reply.send({ results: [] });
    }
  });

  app.get("/search/prospects/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const workspaceId = requireWorkspaceId(request);
    const cache = createSearchCacheService(app.config);

    // The workspace's ICP version now, so the client can tell a stored score is stale. Never cached.
    const currentIcpVersion = await getWorkspaceIcpVersion(app.db, workspaceId).catch(() => null);

    const cached = await cache.getById(workspaceId, id);
    if (cached) return reply.send({ ...cached, currentIcpVersion });

    // Handle case where db might be null (matches other route patterns)
    const svc = createSearchService(app.config, app.db || {} as any);

    // Prefer the workspace's own captured/activated data (e.g. LinkedIn extension)
    // over the OpenSearch corpus or the demo fallback.
    const store = getStore(app.db);
    const [activation, scoreRow] = await Promise.all([
      store.getActivation(workspaceId, id).catch(() => null),
      store.getScore(workspaceId, id).catch(() => null),
    ]);
    const scoreFields = scoreRow
      ? {
          painPoints: scoreRow.painPoints,
          painPointsRationale: scoreRow.painPointsRationale ?? undefined,
          icpScore: scoreRow.score,
          outreachReadiness: scoreRow.priority ?? undefined,
          // Score detail (null on rows scored before it was stored).
          icpVersion: scoreRow.icpVersion ?? null,
          source: scoreRow.source ?? null,
          coverage: scoreRow.coverage ?? null,
          lowConfidence: scoreRow.lowConfidence ?? (scoreRow.coverage == null ? null : scoreRow.coverage < 0.5),
          dimensions: scoreRow.dimensions ?? null,
        }
      : {};
    if (activation && activation.snapshot && Object.keys(activation.snapshot).length > 0) {
      const osDoc = await svc.findExistingProspect(id, workspaceId);
      const fromSnapshot = buildDetailFromSnapshot(
        id,
        activation.companyId ?? id,
        activation.snapshot as Record<string, unknown>,
        activation.updatedAt
      );
      // Snapshot fields win; backfill blanks from the corpus doc; score fields always included.
      return reply.send({ ...(osDoc ?? {}), ...stripEmpty(fromSnapshot), ...scoreFields, currentIcpVersion });
    }

    const result = await svc.getProspectById(id, workspaceId);
    if (!result) {
      return reply.status(404).send({ error: "prospect_not_found" });
    }
    const merged = { ...(result as Record<string, unknown>), ...scoreFields };
    await cache.setById(workspaceId, id, merged);
    return reply.send({ ...merged, currentIcpVersion });
  });
}

/** Drop empty-string/undefined values so they don't overwrite richer corpus fields. */
function stripEmpty<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null || value === "") continue;
    out[key] = value;
  }
  return out as Partial<T>;
}