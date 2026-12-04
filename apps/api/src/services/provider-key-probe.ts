import { DEFAULT_UNIPILE_DSN, type IntegrationProviderId } from "./integration-providers.js";

/**
 * Asks a provider whether a key works, with a call that looks nothing up where the provider has one. "unavailable": the
 * provider did not say (an outage, a rate limit), so nothing is concluded about the key.
 */
export type KeyVerdict = "valid" | "invalid" | "unavailable";

type Body = Record<string, unknown> | undefined;

/**
 * `rejects` recognises a refusal inside a successful answer: some providers answer 200 to a bad key.
 */
async function ask(url: string, init: RequestInit, rejects: (body: Body) => KeyVerdict = () => "valid"): Promise<KeyVerdict> {
  const response = await fetch(url, init);
  if (response.status === 401 || response.status === 403) return "invalid";
  if (!response.ok) return "unavailable";
  const body = (await response.json().catch(() => undefined)) as Body;
  return rejects(body);
}

export async function probeProviderKey(provider: IntegrationProviderId, apiKey: string, signal: AbortSignal, unipileDsn?: string): Promise<KeyVerdict> {
  const key = encodeURIComponent(apiKey);
  switch (provider) {
    case "hunter":
      return ask(`https://api.hunter.io/v2/account?api_key=${key}`, { signal });
    case "zerobounce":
      // A bad key is answered 200 with -1 credits.
      return ask(`https://api.zerobounce.net/v2/getcredits?api_key=${key}`, { signal }, (b) => (Number(b?.Credits) === -1 ? "invalid" : "valid"));
    case "millionverifier":
      return ask(`https://api.millionverifier.com/api/v3/credits?api=${key}`, { signal }, (b) => (b?.error ? "invalid" : "valid"));
    case "neverbounce":
      // Every answer is 200; `status` says what happened (developers.neverbounce.com, error handling).
      return ask(`https://api.neverbounce.com/v4.2/account/info?key=${key}`, { signal }, (b) =>
        b?.status === "success" ? "valid" : b?.status === "auth_failure" ? "invalid" : "unavailable"
      );
    case "pdl": {
      // No account endpoint is documented; "not found" still means the key was accepted.
      const response = await fetch("https://api.peopledatalabs.com/v5/company/enrich?website=peopledatalabs.com", { headers: { "X-Api-Key": apiKey }, signal });
      if (response.status === 401 || response.status === 403) return "invalid";
      return response.ok || response.status === 404 ? "valid" : "unavailable";
    }
    case "datagma":
      return ask(`https://gateway.datagma.net/api/ingress/v1/mine?apiId=${key}`, { signal }, (b) => (b?.code || b?.error ? "invalid" : "valid"));
    case "lusha":
      return ask("https://api.lusha.com/v3/account/usage", { headers: { api_key: apiKey }, signal });
    case "wiza":
      return ask("https://wiza.co/api/meta/credits", { headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" }, signal });
    case "contactout":
      return ask("https://api.contactout.com/v1/stats", { headers: { token: apiKey, Accept: "application/json" }, signal });
    case "unipile":
      return ask(`${unipileDsn || DEFAULT_UNIPILE_DSN}/api/v1/accounts`, { headers: { "X-API-KEY": apiKey, accept: "application/json" }, signal });
    case "apollo":
      // Apollo takes the key in a header only. It answers 200 to any key; `is_logged_in` says whether this one works.
      return ask("https://api.apollo.io/api/v1/auth/health", { headers: { "x-api-key": apiKey, accept: "application/json" }, redirect: "error", signal }, (b) =>
        b?.is_logged_in === true ? "valid" : b?.is_logged_in === false ? "invalid" : "unavailable"
      );
    case "pipedrive":
      // The token goes in a header, never an address. /users/me reads the account the token belongs to.
      return ask("https://api.pipedrive.com/v1/users/me", { headers: { "x-api-token": apiKey, accept: "application/json" }, redirect: "error", signal }, (b) =>
        b?.success === true ? "valid" : "unavailable"
      );
    // Their keys can't be tested (UNTESTABLE_DATA_PROVIDERS); callers don't ask.
    case "kaspr":
    case "cognism":
      return "unavailable";
  }
}
