import type { FastifyInstance, FastifyRequest } from "fastify";
import { enforcePermission } from "@skout/auth";
import { createLogger } from "@skout/observability";

const log = createLogger("route-permissions");

/**
 * R9 (AI-native review F-19) — one map from state-changing routes to the fine-grained permission
 * they need, checked centrally instead of route by route.
 *
 * Shadow first: with RBAC_ENFORCEMENT_ENABLED=false (the default) a missing permission is logged
 * ("rbac shadow deny"), never refused. Watch those logs for legitimate traffic, then turn the flag
 * on; index.ts refuses to start with it on until the RBAC backfill has run.
 *
 * Paths are Fastify route patterns after the /api/v1 prefix. The first matching rule wins, so more
 * specific rules come first. Reads are not listed: workspace membership still governs them.
 */
export interface RoutePermissionRule {
  methods: readonly string[];
  /** Route pattern, as registered (e.g. "/sequences/:id/enroll"). A trailing "*" matches any suffix. */
  path: string;
  permission: string;
}

const WRITE = ["POST", "PUT", "PATCH", "DELETE"] as const;

export const ROUTE_PERMISSIONS: readonly RoutePermissionRule[] = [
  // Agent governance and automation: who may change what runs without a person.
  { methods: ["PUT"], path: "/automation-policy*", permission: "automation:manage" },
  { methods: ["PUT"], path: "/autonomy*", permission: "automation:manage" },
  { methods: ["PUT"], path: "/ai/draft-auto-approve-settings", permission: "automation:manage" },
  { methods: WRITE, path: "/activation-rules*", permission: "automation:manage" },
  { methods: WRITE, path: "/automations*", permission: "automation:manage" },

  // Outreach that reaches people: enrolling, approving what will be sent.
  { methods: ["POST"], path: "/sequences/:id/enroll", permission: "sequences:send" },
  { methods: ["POST"], path: "/sequences/:id/approve-mode-c", permission: "sequences:send" },
  { methods: ["POST"], path: "/sequences/experiments/:id/enroll", permission: "sequences:send" },
  { methods: ["POST"], path: "/ai/drafts/bulk-approve", permission: "sequences:send" },
  { methods: ["POST"], path: "/ai/drafts/:id/approve", permission: "sequences:send" },
  { methods: ["POST"], path: "/dexter/plans/:id/approve", permission: "sequences:send" },
  { methods: ["POST"], path: "/dexter/plans/:id/invoke", permission: "sequences:send" },
  { methods: WRITE, path: "/sequences*", permission: "sequences:manage" },

  // Spending credits.
  { methods: ["POST"], path: "/workbooks/:id/runs", permission: "enrichment.run" },

  // Workspace settings and billing.
  { methods: WRITE, path: "/workspaces/current*", permission: "workspace:manage" },
  { methods: ["POST"], path: "/billing/razorpay/order", permission: "billing:manage" },
  { methods: ["POST"], path: "/billing/razorpay/verify", permission: "billing:manage" },
];

const API_PREFIX = "/api/v1";

function matches(pattern: string, routePath: string): boolean {
  if (pattern.endsWith("*")) return routePath.startsWith(pattern.slice(0, -1));
  return routePath === pattern;
}

/** The permission a request needs, or null when the map does not cover it. Pure, for tests. */
export function requiredPermission(method: string, routeUrl: string | undefined): string | null {
  if (!routeUrl || !routeUrl.startsWith(API_PREFIX)) return null;
  const path = routeUrl.slice(API_PREFIX.length) || "/";
  const m = method.toUpperCase();
  for (const rule of ROUTE_PERMISSIONS) {
    if (rule.methods.includes(m) && matches(rule.path, path)) return rule.permission;
  }
  return null;
}

/** Roles that are not people in the workspace (integration keys, staff impersonation) are out of scope here. */
const PERSON_ROLES = new Set(["owner", "admin", "member", "viewer"]);

export function registerRoutePermissionGate(app: FastifyInstance): void {
  app.addHook("preHandler", async (request: FastifyRequest) => {
    const permission = requiredPermission(request.method, request.routeOptions?.url);
    if (!permission) return;
    const { workspaceId, userId, role } = request as FastifyRequest & { workspaceId?: string; userId?: string; role?: string };
    if (!workspaceId || !userId || !app.db || (role && !PERSON_ROLES.has(role))) return;
    const enforce = app.config.RBAC_ENFORCEMENT_ENABLED;
    try {
      await enforcePermission(app.db, workspaceId, userId, permission, {
        enforce,
        onShadowDeny: (info) =>
          log.warn("rbac shadow deny", { ...info, role, method: request.method, route: request.routeOptions?.url }),
      });
    } catch (err) {
      // Enforced: a denial (or a failed check) refuses the request. Shadow: never change behaviour.
      if (enforce) throw err;
      log.warn("rbac shadow check failed", { permission, err: err instanceof Error ? err.message : String(err) });
    }
  });
}
