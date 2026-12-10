import { describe, expect, it } from "vitest";
import { createRegistryFromConfig, createRegistryWithByok, hasLiveProviders } from "./config.js";

describe("createRegistryFromConfig", () => {
  it("falls back to stub adapters when no keys are set", () => {
    const reg = createRegistryFromConfig({});
    expect(reg.emailFinders[0].name).toBe("stub-hunter");
    expect(reg.emailVerifiers[0].name).toBe("stub-verifier");
    expect(reg.firmographics[0].name).toBe("stub-firmographics");
    expect(reg.phone[0].name).toBe("stub-datagma");
    expect(hasLiveProviders({})).toBe(false);
  });

  it("selects live adapters for the capabilities whose keys are present", () => {
    const reg = createRegistryFromConfig({
      hunterApiKey: "h",
      millionVerifierApiKey: "m",
      zeroBounceApiKey: "z",
      pdlApiKey: "p",
      datagmaApiKey: "d",
      contactOutApiKey: "co",
      revenueBaseApiKey: "r",
      exploriumApiKey: "e",
      coresignalApiKey: "c",
      cognismApiKey: "g",
    });
    expect(reg.emailFinders.map((f) => f.name)).toEqual(["hunter", "datagma"]);
    expect(reg.emailVerifiers.map((v) => v.name)).toEqual(["millionverifier", "zerobounce"]);
    expect(reg.firmographics.map((f) => f.name)).toEqual([
      "revenuebase",
      "datagma",
      "peopledatalabs",
      "explorium",
      "coresignal",
    ]);
    expect(reg.phone.map((p) => p.name)).toEqual(["datagma", "contactout", "cognism"]);
    expect(hasLiveProviders({ hunterApiKey: "h" })).toBe(true);
  });

  it("orders the company and email waterfalls RevenueBase → Wiza → Datagma and Hunter → Datagma → Wiza", () => {
    const reg = createRegistryFromConfig({ revenueBaseApiKey: "r", wizaApiKey: "w", datagmaApiKey: "d", hunterApiKey: "h" });
    expect(reg.firmographics.map((f) => f.name)).toEqual(["revenuebase", "wiza", "datagma"]);
    expect(reg.emailFinders.map((f) => f.name)).toEqual(["hunter", "datagma", "wiza"]);
  });

  it("tries the cheapest provider first from the configured unit costs", () => {
    const reg = createRegistryFromConfig({
      revenueBaseApiKey: "r",
      wizaApiKey: "w",
      datagmaApiKey: "d",
      hunterApiKey: "h",
      unitCosts: { "datagma:fetchCompany": 10_000, "wiza:fetchCompany": 40_000, "revenuebase:fetchCompany": 25_000, "datagma:findEmail": 20_000, "wiza:findEmail": 50_000 },
    });
    expect(reg.firmographics.map((f) => f.name)).toEqual(["datagma", "revenuebase", "wiza"]);
    // Hunter has no price configured, so it goes after the priced finders.
    expect(reg.emailFinders.map((f) => f.name)).toEqual(["datagma", "wiza", "hunter"]);
  });

  it("keeps a workspace's own key ahead of cheaper platform providers", () => {
    const reg = createRegistryWithByok(
      { datagmaApiKey: "d", wizaApiKey: "w", unitCosts: { "datagma:fetchCompany": 1, "wiza:fetchCompany": 100 } },
      { wizaApiKey: "own" }
    );
    expect(reg.firmographics.map((f) => [f.name, (f as { credentialSource?: string }).credentialSource])).toEqual([
      ["wiza", "workspace"],
      ["datagma", "platform"],
      ["wiza", "platform"],
    ]);
  });

  it("uses the Hunter verifier only when no dedicated verifier key is set", () => {
    const reg = createRegistryFromConfig({ hunterApiKey: "h" });
    expect(reg.emailVerifiers.map((v) => v.name)).toEqual(["hunter-verify"]);
  });

  it("keeps provider methods after BYOK credential wrapping", () => {
    const reg = createRegistryFromConfig({
      revenueBaseApiKey: "r",
      exploriumApiKey: "e",
      millionVerifierApiKey: "m",
      zeroBounceApiKey: "z",
    });
    for (const p of reg.firmographics) {
      expect(typeof p.fetchCompany).toBe("function");
    }
    for (const p of reg.emailVerifiers) {
      expect(typeof p.verify).toBe("function");
    }
  });
});
