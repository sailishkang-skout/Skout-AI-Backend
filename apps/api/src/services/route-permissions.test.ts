import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { requiredPermission, ROUTE_PERMISSIONS } from "./route-permissions.js";

describe("R9 — route permission map", () => {
  it.each([
    ["PUT", "/api/v1/automation-policy", "automation:manage"],
    ["PUT", "/api/v1/automation-policy/roles", "automation:manage"],
    ["PUT", "/api/v1/ai/draft-auto-approve-settings", "automation:manage"],
    ["POST", "/api/v1/activation-rules/runs/:runId/approve", "automation:manage"],
    ["POST", "/api/v1/sequences/:id/enroll", "sequences:send"],
    ["POST", "/api/v1/sequences", "sequences:manage"],
    ["PATCH", "/api/v1/sequences/:id", "sequences:manage"],
    ["POST", "/api/v1/ai/drafts/:id/approve", "sequences:send"],
    ["POST", "/api/v1/dexter/plans/:id/invoke", "sequences:send"],
    ["POST", "/api/v1/workbooks/:id/runs", "enrichment.run"],
    ["POST", "/api/v1/billing/razorpay/order", "billing:manage"],
  ])("%s %s needs %s", (method, url, permission) => {
    expect(requiredPermission(method, url)).toBe(permission);
  });

  it("leaves reads and unmapped routes to membership", () => {
    expect(requiredPermission("GET", "/api/v1/sequences")).toBeNull();
    expect(requiredPermission("GET", "/api/v1/automation-policy")).toBeNull();
    expect(requiredPermission("POST", "/api/v1/ai/chat")).toBeNull();
    expect(requiredPermission("POST", "/public/v1/sequences")).toBeNull();
    expect(requiredPermission("POST", undefined)).toBeNull();
  });

  it("does not let /workbooks/:id/runs cover pause/resume, which are not spends", () => {
    expect(requiredPermission("POST", "/api/v1/workbooks/:id/runs/:runId/pause")).toBeNull();
  });

  it("every rule matches at least one registered route (no dead rules)", () => {
    const dir = join(__dirname, "..", "routes");
    const source = readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && !f.includes(".test."))
      .map((f) => readFileSync(join(dir, f), "utf8"))
      .join("\n");
    const registered = [...source.matchAll(/app\.(post|put|patch|delete)\("([^"]+)"/g)].map((m) => ({
      method: m[1]!.toUpperCase(),
      path: m[2]!,
    }));
    for (const rule of ROUTE_PERMISSIONS) {
      const hit = registered.some(
        (r) =>
          rule.methods.includes(r.method) &&
          (rule.path.endsWith("*") ? r.path.startsWith(rule.path.slice(0, -1)) : r.path === rule.path)
      );
      expect(hit, `${rule.methods.join("|")} ${rule.path}`).toBe(true);
    }
  });
});

describe("R9 — gate behaviour", () => {
  /** A db answering getMemberPermissions' two queries: the member's roles, then their grants. */
  function permissionsDb(granted: string[] | Error) {
    let call = 0;
    return {
      select: () => ({
        from: () => ({
          where: async () => {
            if (granted instanceof Error) throw granted;
            call++;
            return call === 1 ? [{ roleId: "role-1" }] : granted.map((permissionKey) => ({ permissionKey }));
          },
        }),
      }),
    };
  }

  async function run(opts: { enforce: boolean; granted: string[] | Error }) {
    const Fastify = (await import("fastify")).default;
    const { registerRoutePermissionGate } = await import("./route-permissions.js");
    const app = Fastify();
    app.decorate("db", permissionsDb(opts.granted) as never);
    app.decorate("config", { RBAC_ENFORCEMENT_ENABLED: opts.enforce } as never);
    app.addHook("onRequest", async (req) => {
      Object.assign(req, { workspaceId: "ws-1", userId: "u-1", role: "member" });
    });
    registerRoutePermissionGate(app);
    app.put("/api/v1/automation-policy", async () => ({ ok: true }));
    app.setErrorHandler((err, _req, reply) => reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: (err as Error).message }));
    const res = await app.inject({ method: "PUT", url: "/api/v1/automation-policy" });
    return res.statusCode;
  }

  it("shadow mode lets a member without the permission through", async () => {
    expect(await run({ enforce: false, granted: [] })).toBe(200);
  });
  it("shadow mode never fails a request because the check errored", async () => {
    expect(await run({ enforce: false, granted: new Error("db down") })).toBe(200);
  });
  it("enforced mode refuses a member without the permission", async () => {
    expect(await run({ enforce: true, granted: ["sequences:send"] })).toBe(403);
  });
  it("enforced mode lets a member with the permission through", async () => {
    expect(await run({ enforce: true, granted: ["automation:manage"] })).toBe(200);
  });
});
