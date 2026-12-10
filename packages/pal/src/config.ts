import { HunterEmailFinder, HunterEmailVerifier } from "./adapters/hunter.js";
import { MillionVerifier } from "./adapters/millionverifier.js";
import { ZeroBounce } from "./adapters/zerobounce.js";
import { NeverBounce } from "./adapters/neverbounce.js";
import { PeopleDataLabsFirmographics } from "./adapters/peopledatalabs.js";
import { RevenueBaseFirmographics } from "./adapters/revenuebase.js";
import { ExploriumFirmographics } from "./adapters/explorium.js";
import { CoresignalFirmographics } from "./adapters/coresignal.js";
import { DatagmaEmailFinder, DatagmaFirmographics, DatagmaPhone } from "./adapters/datagma.js";
import { KasprPhone } from "./adapters/kaspr.js";
import { LushaPhone } from "./adapters/lusha.js";
import { ContactOutPhone } from "./adapters/contactout.js";
import { CognismPhone } from "./adapters/cognism.js";
import { WizaEmailFinder, WizaFirmographics, WizaPhone } from "./adapters/wiza.js";
import {
  StubEmailFinder,
  StubEmailVerifier,
  StubFirmographics,
  StubPhoneProvider,
} from "./adapters/stub.js";
import type { CredentialSource, ProviderRegistry, WithCredential } from "./types.js";

/** Treat CDK placeholders and blank env as "no key" so we do not call live APIs with junk. */
export function isLiveApiKey(value: string | undefined): value is string {
  if (!value?.trim()) return false;
  const v = value.trim().toLowerCase();
  return v !== "replace-me" && v !== "changeme" && v !== "placeholder";
}

export interface PalConfig {
  hunterApiKey?: string;
  millionVerifierApiKey?: string;
  zeroBounceApiKey?: string;
  neverBounceApiKey?: string;
  pdlApiKey?: string;
  revenueBaseApiKey?: string;
  exploriumApiKey?: string;
  coresignalApiKey?: string;
  datagmaApiKey?: string;
  kasprApiKey?: string;
  lushaApiKey?: string;
  contactOutApiKey?: string;
  cognismApiKey?: string;
  wizaApiKey?: string;

  hunterBaseUrl?: string;
  millionVerifierBaseUrl?: string;
  zeroBounceBaseUrl?: string;
  neverBounceBaseUrl?: string;
  pdlBaseUrl?: string;
  revenueBaseBaseUrl?: string;
  exploriumBaseUrl?: string;
  coresignalBaseUrl?: string;
  datagmaBaseUrl?: string;
  kasprBaseUrl?: string;
  lushaBaseUrl?: string;
  contactOutBaseUrl?: string;
  cognismBaseUrl?: string;
  wizaBaseUrl?: string;

  /**
   * What one successful call costs us, keyed "provider:operation" (e.g. "wiza:fetchCompany"), in
   * any consistent unit (the API passes USD millionths from PROVIDER_UNIT_COSTS_JSON). Each
   * waterfall is tried cheapest first; providers with no known cost keep their default order after
   * the priced ones. The first provider that answers ends the waterfall, so one lookup is billed once.
   */
  unitCosts?: Record<string, number>;

  requestTimeoutMs?: number;
}

function withCredential<T extends { name: string }>(
  adapter: T,
  source: CredentialSource
): WithCredential<T> {
  // Object.assign preserves class methods on the prototype; object spread does not.
  return Object.assign(adapter, { credentialSource: source }) as WithCredential<T>;
}

/** Build registry — workspace keys first, then platform keys, then stubs. */
export function createRegistryWithByok(
  platformCfg: PalConfig,
  workspaceCfg: Partial<PalConfig> = {}
): ProviderRegistry {
  const t = platformCfg.requestTimeoutMs ?? workspaceCfg.requestTimeoutMs;

  const emailFinders: ProviderRegistry["emailFinders"] = [];
  if (isLiveApiKey(workspaceCfg.hunterApiKey)) {
    emailFinders.push(
      withCredential(new HunterEmailFinder(workspaceCfg.hunterApiKey, platformCfg.hunterBaseUrl, t), "workspace")
    );
  }
  if (isLiveApiKey(platformCfg.hunterApiKey)) {
    emailFinders.push(
      withCredential(new HunterEmailFinder(platformCfg.hunterApiKey, platformCfg.hunterBaseUrl, t), "platform")
    );
  }
  // Datagma runs next: fast, verifies the address itself, and does not bill a catch-all guess.
  if (isLiveApiKey(workspaceCfg.datagmaApiKey)) {
    emailFinders.push(
      withCredential(new DatagmaEmailFinder(workspaceCfg.datagmaApiKey, platformCfg.datagmaBaseUrl, t), "workspace")
    );
  }
  if (isLiveApiKey(platformCfg.datagmaApiKey)) {
    emailFinders.push(
      withCredential(new DatagmaEmailFinder(platformCfg.datagmaApiKey, platformCfg.datagmaBaseUrl, t), "platform")
    );
  }
  // Wiza reveal runs last: it is slower (async) and billed per reveal.
  if (isLiveApiKey(workspaceCfg.wizaApiKey)) {
    emailFinders.push(
      withCredential(new WizaEmailFinder(workspaceCfg.wizaApiKey, platformCfg.wizaBaseUrl, t), "workspace")
    );
  }
  if (isLiveApiKey(platformCfg.wizaApiKey)) {
    emailFinders.push(
      withCredential(new WizaEmailFinder(platformCfg.wizaApiKey, platformCfg.wizaBaseUrl, t), "platform")
    );
  }
  if (emailFinders.length === 0) emailFinders.push(new StubEmailFinder());

  const emailVerifiers: ProviderRegistry["emailVerifiers"] = [];
  const addVerifier = (
    wsKey: string | undefined,
    platformKey: string | undefined,
    factory: (key: string) => ProviderRegistry["emailVerifiers"][number]
  ) => {
    if (isLiveApiKey(wsKey)) emailVerifiers.push(withCredential(factory(wsKey), "workspace"));
    if (isLiveApiKey(platformKey)) emailVerifiers.push(withCredential(factory(platformKey), "platform"));
  };

  addVerifier(
    workspaceCfg.millionVerifierApiKey,
    platformCfg.millionVerifierApiKey,
    (key) => new MillionVerifier(key, platformCfg.millionVerifierBaseUrl, t)
  );
  addVerifier(
    workspaceCfg.zeroBounceApiKey,
    platformCfg.zeroBounceApiKey,
    (key) => new ZeroBounce(key, platformCfg.zeroBounceBaseUrl, t)
  );
  addVerifier(
    workspaceCfg.neverBounceApiKey,
    platformCfg.neverBounceApiKey,
    (key) => new NeverBounce(key, platformCfg.neverBounceBaseUrl, t)
  );

  if (emailVerifiers.length === 0) {
    if (isLiveApiKey(workspaceCfg.hunterApiKey)) {
      emailVerifiers.push(
        withCredential(
          new HunterEmailVerifier(workspaceCfg.hunterApiKey, platformCfg.hunterBaseUrl, t),
          "workspace"
        )
      );
    }
    if (isLiveApiKey(platformCfg.hunterApiKey)) {
      emailVerifiers.push(
        withCredential(
          new HunterEmailVerifier(platformCfg.hunterApiKey, platformCfg.hunterBaseUrl, t),
          "platform"
        )
      );
    }
  }
  if (emailVerifiers.length === 0) emailVerifiers.push(new StubEmailVerifier());

  const firmographics: ProviderRegistry["firmographics"] = [];
  const addFirmographics = (
    wsKey: string | undefined,
    platformKey: string | undefined,
    factory: (key: string) => ProviderRegistry["firmographics"][number]
  ) => {
    if (isLiveApiKey(wsKey)) firmographics.push(withCredential(factory(wsKey), "workspace"));
    if (isLiveApiKey(platformKey)) firmographics.push(withCredential(factory(platformKey), "platform"));
  };

  // Waterfall: the first provider that knows the company answers and the rest are not called,
  // so one lookup is billed by one provider. RevenueBase bills only a match; Wiza bills 2 credits
  // only when it finds the company.
  addFirmographics(workspaceCfg.revenueBaseApiKey, platformCfg.revenueBaseApiKey, (key) =>
    new RevenueBaseFirmographics(key, platformCfg.revenueBaseBaseUrl, t)
  );
  addFirmographics(workspaceCfg.wizaApiKey, platformCfg.wizaApiKey, (key) =>
    new WizaFirmographics(key, platformCfg.wizaBaseUrl, t)
  );
  addFirmographics(workspaceCfg.datagmaApiKey, platformCfg.datagmaApiKey, (key) =>
    new DatagmaFirmographics(key, platformCfg.datagmaBaseUrl, t)
  );
  addFirmographics(workspaceCfg.pdlApiKey, platformCfg.pdlApiKey, (key) =>
    new PeopleDataLabsFirmographics(key, platformCfg.pdlBaseUrl, t)
  );
  addFirmographics(workspaceCfg.exploriumApiKey, platformCfg.exploriumApiKey, (key) =>
    new ExploriumFirmographics(key, platformCfg.exploriumBaseUrl, t)
  );
  addFirmographics(workspaceCfg.coresignalApiKey, platformCfg.coresignalApiKey, (key) =>
    new CoresignalFirmographics(key, platformCfg.coresignalBaseUrl, t)
  );
  if (firmographics.length === 0) firmographics.push(new StubFirmographics());

  const phone: ProviderRegistry["phone"] = [];
  const addPhone = (
    wsKey: string | undefined,
    platformKey: string | undefined,
    factory: (key: string) => ProviderRegistry["phone"][number]
  ) => {
    if (isLiveApiKey(wsKey)) phone.push(withCredential(factory(wsKey), "workspace"));
    if (isLiveApiKey(platformKey)) phone.push(withCredential(factory(platformKey), "platform"));
  };

  addPhone(workspaceCfg.datagmaApiKey, platformCfg.datagmaApiKey, (key) =>
    new DatagmaPhone(key, platformCfg.datagmaBaseUrl, t)
  );
  addPhone(workspaceCfg.wizaApiKey, platformCfg.wizaApiKey, (key) =>
    new WizaPhone(key, platformCfg.wizaBaseUrl, t)
  );
  addPhone(workspaceCfg.kasprApiKey, platformCfg.kasprApiKey, (key) =>
    new KasprPhone(key, platformCfg.kasprBaseUrl, t)
  );
  addPhone(workspaceCfg.lushaApiKey, platformCfg.lushaApiKey, (key) =>
    new LushaPhone(key, platformCfg.lushaBaseUrl, t)
  );
  addPhone(workspaceCfg.contactOutApiKey, platformCfg.contactOutApiKey, (key) =>
    new ContactOutPhone(key, platformCfg.contactOutBaseUrl, t)
  );
  addPhone(workspaceCfg.cognismApiKey, platformCfg.cognismApiKey, (key) =>
    new CognismPhone(key, platformCfg.cognismBaseUrl, t)
  );
  if (phone.length === 0) phone.push(new StubPhoneProvider());

  const costs = platformCfg.unitCosts ?? workspaceCfg.unitCosts;
  return {
    firmographics: cheapestFirst(firmographics, "fetchCompany", costs),
    emailFinders: cheapestFirst(emailFinders, "findEmail", costs),
    emailVerifiers: cheapestFirst(emailVerifiers, "verify", costs),
    phone: cheapestFirst(phone, "fetchPhone", costs),
  };
}

/**
 * Order one waterfall by what a successful call costs. A workspace's own key (it pays, not us)
 * stays ahead of platform keys; within each group priced providers come first, cheapest first,
 * and unpriced ones keep their default order. Stable, so equal costs keep the default order.
 */
export function cheapestFirst<T extends { name: string; credentialSource?: CredentialSource }>(
  providers: T[],
  operation: string,
  costs: Record<string, number> | undefined
): T[] {
  if (!costs || !Object.keys(costs).length) return providers;
  const lookup = new Map(Object.entries(costs).map(([k, v]) => [k.toLowerCase(), v]));
  const costOf = (p: T) => lookup.get(`${p.name}:${operation}`.toLowerCase());
  return providers
    .map((p, i) => ({ p, i, own: p.credentialSource === "workspace" ? 0 : 1, cost: costOf(p) }))
    .sort((a, b) =>
      a.own - b.own ||
      (a.cost === undefined ? 1 : 0) - (b.cost === undefined ? 1 : 0) ||
      (a.cost ?? 0) - (b.cost ?? 0) ||
      a.i - b.i
    )
    .map((x) => x.p);
}

/** Build registry — live adapters when keys present, stub fallback otherwise. */
export function createRegistryFromConfig(
  cfg: PalConfig,
  workspaceCfg?: Partial<PalConfig>
): ProviderRegistry {
  return createRegistryWithByok(cfg, workspaceCfg);
}

export function hasLiveProviders(cfg: PalConfig): boolean {
  return [
    cfg.hunterApiKey,
    cfg.millionVerifierApiKey,
    cfg.zeroBounceApiKey,
    cfg.neverBounceApiKey,
    cfg.pdlApiKey,
    cfg.revenueBaseApiKey,
    cfg.exploriumApiKey,
    cfg.coresignalApiKey,
    cfg.datagmaApiKey,
    cfg.kasprApiKey,
    cfg.lushaApiKey,
    cfg.contactOutApiKey,
    cfg.cognismApiKey,
    cfg.wizaApiKey,
  ].some(isLiveApiKey);
}
