/**
 * A stand-in phone provider (Lusha's address) for run tests: who is asked decides the answer. A first name starting
 * "Miss" is not found, "Err" fails, "Timeout" never answers in time, "Busy" is refused for being too fast while `busy` allows, anyone else has a number.
 */
export interface FakeProvider {
  /** First name and key of every call, in order. */
  calls: Array<{ name: string; key: string }>;
  busy: number;
  delayMs: number;
}

export const phoneFor = (name: string) => `+1415${String([...name.toLowerCase()].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 10_000_000, 7)).padStart(7, "0")}`;

export function fakeFetch(provider: FakeProvider, onCall?: (name: string) => void) {
  return async (url: string | URL, init: RequestInit = {}) => {
    const asked = new URL(String(url));
    if (asked.host !== "api.lusha.com") throw new Error(`unexpected call to ${asked.host}`);
    // The adapter sends names in lower case.
    const name = (asked.searchParams.get("firstName") ?? "").toLowerCase();
    provider.calls.push({ name, key: (init.headers as Record<string, string>).api_key ?? "" });
    onCall?.(name);
    if (provider.delayMs) await new Promise((resolve) => setTimeout(resolve, provider.delayMs));
    if (name.startsWith("timeout")) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (name.startsWith("err")) return new Response("broken", { status: 500 });
    if (name.startsWith("busy") && provider.busy > 0) {
      provider.busy -= 1;
      return new Response("slow down", { status: 429 });
    }
    return Response.json({ contact: { phoneNumbers: name.startsWith("miss") ? [] : [{ number: phoneFor(name) }] } });
  };
}

/** The server settings runs are tested with: one managed phone provider, nothing else configured. */
export const RUN_TEST_PROVIDERS: Record<string, string | undefined> = {
  LUSHA_API_KEY: "platform-lusha-key",
  DATAGMA_API_KEY: undefined,
  WIZA_API_KEY: undefined,
  KASPR_API_KEY: undefined,
  CONTACTOUT_API_KEY: undefined,
  COGNISM_API_KEY: undefined,
  HUNTER_API_KEY: undefined,
  LUSHA_BASE_URL: undefined,
  EMAIL_INTEL_SERVICE_URL: undefined,
  INTERNAL_WORKSPACE_ID: "00000000-0000-4000-8000-00000000c0de",
};
