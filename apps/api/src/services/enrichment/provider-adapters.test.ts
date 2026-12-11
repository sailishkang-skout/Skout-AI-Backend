import { describe, expect, it } from "vitest";
import { OWN_KEY_DATA_PROVIDERS, WORKBOOK_PROVIDERS_BY_OPERATION, WORKBOOK_PROVIDER_OPERATIONS, managedOrderProblem } from "@skout/shared";
import { COLUMN_OPERATIONS } from "@skout/pal";
import { loadEnv, type Env } from "../../config/env.js";
import { INTEGRATION_PROVIDERS } from "../integration-providers.js";
import { OWN_KEY_PROVIDERS } from "../workbook-v2-column-config.js";
import { workbookAdapter } from "./provider-adapters.js";

const KEYS = ["HUNTER", "MILLIONVERIFIER", "ZEROBOUNCE", "NEVERBOUNCE", "PDL", "REVENUEBASE", "EXPLORIUM", "CORESIGNAL", "DATAGMA", "KASPR", "LUSHA", "CONTACTOUT", "COGNISM", "WIZA"];
const none = Object.fromEntries(KEYS.map((k) => [`${k}_API_KEY`, undefined]));
const bare = { ...loadEnv(), ...none, EMAIL_INTEL_SERVICE_URL: undefined } as Env;
const full = { ...bare, ...Object.fromEntries(KEYS.map((k) => [`${k}_API_KEY`, `platform-${k.toLowerCase()}`])), EMAIL_INTEL_ENABLED: "true", EMAIL_INTEL_SERVICE_URL: "http://email-intel.test" } as Env;
const METHOD = { find_email: "findEmail", verify_email: "verify", find_phone: "fetchPhone", company_data: "fetchCompany" } as const;

describe("workbook provider capabilities (WB2-042, WB2-044)", () => {
  it("cover exactly the waterfall's operations", () => {
    expect([...WORKBOOK_PROVIDER_OPERATIONS].sort()).toEqual([...COLUMN_OPERATIONS].sort());
  });

  const pairs = Object.entries(WORKBOOK_PROVIDERS_BY_OPERATION).flatMap(([operation, providers]) => providers.map((provider) => [operation, provider] as const));

  it.each(pairs)("%s: %s has a real adapter for Skout's key, named by its id", (operation, provider) => {
    const adapter = workbookAdapter(full, operation as never, provider, "platform");
    expect(adapter).toMatchObject({ name: provider, credentialSource: "platform" });
    expect(typeof (adapter as unknown as Record<string, unknown>)[METHOD[operation as keyof typeof METHOD]]).toBe("function");
    expect(workbookAdapter(bare, operation as never, provider, "platform"), "no key, no adapter and no stub").toBeNull();
  });

  it.each(pairs.filter(([, p]) => (OWN_KEY_DATA_PROVIDERS as readonly string[]).includes(p)))("%s: %s has an adapter for a workspace's own key", (operation, provider) => {
    expect(workbookAdapter(bare, operation as never, provider, "workspace", "own-key-12345")).toMatchObject({ name: provider, credentialSource: "workspace" });
    // Never Skout's key in place of a missing own one.
    expect(workbookAdapter(full, operation as never, provider, "workspace")).toBeNull();
  });

  it("gives no adapter for an operation a provider can't serve", () => {
    expect(workbookAdapter(full, "find_phone", "hunter", "platform")).toBeNull();
    expect(workbookAdapter(full, "company_domain", "pdl", "platform")).toBeNull();
    expect(workbookAdapter(full, "find_email", "email-intel", "workspace", "x-key-12345")).toBeNull();
  });

  it("lets workspaces connect every own-key provider, and columns use each where it works", () => {
    const connectable = INTEGRATION_PROVIDERS.filter((p) => p.category === "enrichment").map((p) => p.id).sort();
    expect(connectable).toEqual([...OWN_KEY_DATA_PROVIDERS].sort());
    expect(OWN_KEY_PROVIDERS).toEqual({
      find_email: ["hunter", "wiza"],
      verify_email: ["millionverifier", "zerobounce", "neverbounce", "hunter"],
      find_phone: ["datagma", "wiza", "kaspr", "lusha", "contactout", "cognism"],
      company_data: ["pdl"],
      linkedin_profile: [],
      company_domain: [],
    });
  });

  it("refuses a managed order that names the wrong provider or one twice", () => {
    expect(managedOrderProblem("find_phone", ["lusha", "datagma"])).toBeNull();
    expect(managedOrderProblem("find_phone", [])).toBeNull();
    expect(managedOrderProblem("find_phone", ["hunter"])).toContain("cannot be used");
    expect(managedOrderProblem("find_phone", ["lusha", "lusha"])).toContain("once");
    expect(managedOrderProblem("find_fax", [])).toContain("must be one of");
  });
});
