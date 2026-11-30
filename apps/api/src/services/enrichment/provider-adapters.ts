import { createRegistryWithByok, isLiveApiKey, type CompanyDomainProvider, type CredentialSource, type EmailFinder, type EmailVerifier, type FirmographicsProvider, type PalConfig, type PersonProfileProvider, type PhoneProvider, type ProviderRegistry } from "@skout/pal";
import type { WorkbookProviderOperation } from "@skout/shared";
import type { Env } from "../../config/env.js";
import { isEmailIntelConfigured } from "../email-intel.service.js";
import { EmailIntelFinder, EmailIntelVerifier } from "./email-intel-providers.js";

/**
 * One provider's adapter for one workbook operation, built with one key (WB2-044). The adapters are PAL's own; this
 * only picks them out by provider id, so there is no second registry.
 */
export type WorkbookAdapter = (EmailFinder | EmailVerifier | PhoneProvider | FirmographicsProvider | PersonProfileProvider | CompanyDomainProvider) & {
  credentialSource: CredentialSource;
};

/** Where each provider's key and address sit in PAL's configuration, and in the server's. */
const SETTINGS: Record<string, { key: keyof PalConfig; baseUrl: keyof PalConfig; envKey: keyof Env; envUrl: keyof Env }> = Object.fromEntries(
  (
    [
      ["hunter", "hunter", "HUNTER"],
      ["millionverifier", "millionVerifier", "MILLIONVERIFIER"],
      ["zerobounce", "zeroBounce", "ZEROBOUNCE"],
      ["neverbounce", "neverBounce", "NEVERBOUNCE"],
      ["pdl", "pdl", "PDL"],
      ["revenuebase", "revenueBase", "REVENUEBASE"],
      ["explorium", "explorium", "EXPLORIUM"],
      ["coresignal", "coresignal", "CORESIGNAL"],
      ["datagma", "datagma", "DATAGMA"],
      ["kaspr", "kaspr", "KASPR"],
      ["lusha", "lusha", "LUSHA"],
      ["contactout", "contactOut", "CONTACTOUT"],
      ["cognism", "cognism", "COGNISM"],
      ["wiza", "wiza", "WIZA"],
    ] as const
  ).map(([id, pal, env]) => [id, { key: `${pal}ApiKey`, baseUrl: `${pal}BaseUrl`, envKey: `${env}_API_KEY`, envUrl: `${env}_BASE_URL` }])
) as never;

/** Skout's own key for a provider, when the server has a real one. */
export function platformProviderKey(config: Env, provider: string): string | null {
  const key = SETTINGS[provider] ? (config[SETTINGS[provider].envKey] as string | undefined) : undefined;
  return isLiveApiKey(key) ? key : null;
}

export function providerBaseUrl(config: Env, provider: string): string {
  return (SETTINGS[provider] && (config[SETTINGS[provider].envUrl] as string | undefined)) || "";
}

const ROLE: Partial<Record<WorkbookProviderOperation, keyof ProviderRegistry>> = {
  find_email: "emailFinders",
  verify_email: "emailVerifiers",
  find_phone: "phone",
  company_data: "firmographics",
};
/** PAL names two adapters differently from the provider. */
const ADAPTER_NAMES: Record<string, string[]> = { hunter: ["hunter", "hunter-verify"], pdl: ["peopledatalabs"] };

/**
 * The adapter, named by provider id, or null when the provider can't serve the operation or has no usable key. For
 * Skout's own providers pass no `apiKey`: the server's is used.
 */
export function workbookAdapter(config: Env, operation: WorkbookProviderOperation, provider: string, source: CredentialSource, apiKey?: string): WorkbookAdapter | null {
  const role = ROLE[operation];
  if (!role) return null;
  if (provider === "email-intel") {
    if (source !== "platform" || !isEmailIntelConfigured(config)) return null;
    const adapter = operation === "find_email" ? new EmailIntelFinder(config) : operation === "verify_email" ? new EmailIntelVerifier(config) : null;
    return adapter ? Object.assign(adapter, { credentialSource: source }) : null;
  }
  const settings = SETTINGS[provider];
  const key = source === "platform" ? platformProviderKey(config, provider) : apiKey;
  if (!settings || !isLiveApiKey(key ?? undefined)) return null;
  const base = { requestTimeoutMs: config.ENRICHMENT_REQUEST_TIMEOUT_MS, [settings.baseUrl]: providerBaseUrl(config, provider) || undefined } as PalConfig;
  const own = { [settings.key]: key } as Partial<PalConfig>;
  const registry = source === "platform" ? createRegistryWithByok({ ...base, ...own }) : createRegistryWithByok(base, own);
  // Only this provider's key was given, so anything else in the registry is a stub and is never picked.
  const names = ADAPTER_NAMES[provider] ?? [provider];
  const found = (registry[role] as Array<{ name: string }>).find((a) => names.includes(a.name));
  // Defined on the instance: adapters declare `name` as their own field.
  return found ? (Object.defineProperty(found, "name", { value: provider }) as unknown as WorkbookAdapter) : null;
}
