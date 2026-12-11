// cSpell:ignore skout
import { isSyntheticCaptureDomain, splitName } from "@skout/pal";
import type {
  EmailFindContext,
  EmailFinder,
  EmailVerification,
  EmailVerifier,
  FoundEmail,
  ProviderRegistry,
} from "@skout/pal";
import type { Env } from "../../config/env.js";
import {
  discoverEmail,
  EmailIntelUnavailableError,
  isEmailIntelConfigured,
  verifyEmail,
  type EmailIntelStatus,
} from "../email-intel.service.js";

/*
 * Plugs our own Email Intelligence service into the enrichment engine's provider waterfall.
 *
 * Before this, /prospects/:id/enrich only ever called Hunter / MillionVerifier / etc.; the
 * email-intel service was reachable only from the list-verify and verify-email endpoints.
 *
 * Both adapters THROW when email-intel cannot give a conclusive answer. The engine records a
 * throw as an "error" attempt and moves on to the next provider — which is exactly what we want
 * (the engine stops at the first provider that returns a value, so a non-answer must not be one).
 */

type EmailIntelConfig = Pick<
  Env,
  "EMAIL_INTEL_SERVICE_URL" | "EMAIL_INTEL_TIMEOUT_MS" | "EMAIL_INTEL_DISCOVER_TIMEOUT_MS"
> & { EMAIL_INTEL_ENABLED?: Env["EMAIL_INTEL_ENABLED"] };

/*
 * Circuit breaker. email-intel sits first in both waterfalls, so when it is down every lookup
 * waited out its full timeout (60s discover + 15s verify) before Hunter / Wiza / MillionVerifier
 * were even asked — on staging, where its SMTP worker is off and port 25 is blocked, that was
 * every Find email (~80s) and every bulk-enrich row. After two "unavailable" failures in a row
 * (timeout, network, 5xx) it is skipped instantly for a cool-down. When the cool-down ends the
 * next call is still skipped, but fires that call in the background as a probe; a probe that
 * succeeds closes the breaker. No user request waits on a service that is known to be down.
 * State is per process and per service URL.
 */
const FAILURES_TO_OPEN = 2;
const COOL_DOWN_MS = 10 * 60_000;

class EmailIntelSkippedError extends Error {
  constructor() {
    super("email-intel skipped: service unavailable recently (circuit open)");
    this.name = "EmailIntelSkippedError";
  }
}

/** True when the failure says the service is unhealthy, not that our request or the mailbox was. */
function isOutage(err: unknown): boolean {
  if (!(err instanceof EmailIntelUnavailableError)) return false;
  return err.upstreamStatus === undefined || err.upstreamStatus >= 500;
}

class Breaker {
  private failures = 0;
  private openUntil = 0;
  private probing = false;

  async call<T>(fn: () => Promise<T>): Promise<T> {
    if (this.openUntil) {
      if (Date.now() >= this.openUntil && !this.probing) this.probe(fn);
      throw new EmailIntelSkippedError();
    }
    try {
      const value = await fn();
      this.failures = 0;
      return value;
    } catch (err) {
      if (isOutage(err)) {
        this.failures += 1;
        if (this.failures >= FAILURES_TO_OPEN) this.openUntil = Date.now() + COOL_DOWN_MS;
      } else {
        this.failures = 0;
      }
      throw err;
    }
  }

  private probe(fn: () => Promise<unknown>): void {
    this.probing = true;
    void fn()
      .then(
        () => this.close(),
        (err: unknown) => {
          if (isOutage(err)) this.openUntil = Date.now() + COOL_DOWN_MS;
          else this.close();
        }
      )
      .finally(() => {
        this.probing = false;
      });
  }

  private close(): void {
    this.failures = 0;
    this.openUntil = 0;
  }
}

const breakers = new Map<string, Breaker>();

function breakerFor(config: EmailIntelConfig): Breaker {
  const key = config.EMAIL_INTEL_SERVICE_URL ?? "";
  let b = breakers.get(key);
  if (!b) breakers.set(key, (b = new Breaker()));
  return b;
}

/** Test hook: forget every breaker's state. */
export function resetEmailIntelBreakers(): void {
  breakers.clear();
}

/** The SMTP/DNS check itself failed (e.g. Gmail blocks port 25) — says nothing about the mailbox. */
const INCONCLUSIVE: ReadonlySet<EmailIntelStatus> = new Set(["SMTP_ERROR", "DNS_ERROR", "NO_MX"]);

const VERDICT: Record<EmailIntelStatus, EmailVerification["status"]> = {
  VERIFIED: "valid",
  INVALID: "invalid",
  CATCH_ALL: "catch_all",
  TEMPORARY: "unknown",
  NO_MX: "unknown",
  DNS_ERROR: "unknown",
  SMTP_ERROR: "unknown",
  UNKNOWN: "unknown",
};

export class EmailIntelVerifier implements EmailVerifier {
  readonly name = "email-intel";
  constructor(private readonly config: EmailIntelConfig) {}

  async verify(email: string): Promise<EmailVerification> {
    const address = email.trim().toLowerCase();
    const result = await breakerFor(this.config).call(() => verifyEmail(this.config, address));
    const status = result.verificationStatus?.status;
    if (!result.success || !status) throw new Error("email-intel returned no verdict");
    if (INCONCLUSIVE.has(status)) throw new Error(`email-intel inconclusive (${status})`);

    const verdict = VERDICT[status] ?? "unknown";
    const confidence = result.sendEligibility?.decisionConfidence;
    return {
      status: verdict,
      deliverabilityScore: typeof confidence === "number" ? confidence : verdict === "valid" ? 90 : 0,
      catchAll: result.catchAll ?? verdict === "catch_all",
      risky: verdict === "catch_all" || verdict === "unknown",
    };
  }
}

/** Only candidates the service itself rates as verified-quality are worth returning as "found". */
const ACCEPTED_DECISIONS: ReadonlySet<string> = new Set(["STRONG", "GOOD"]);

function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}

export class EmailIntelFinder implements EmailFinder {
  readonly name = "email-intel";
  constructor(private readonly config: EmailIntelConfig) {}

  async findEmail(fullName: string, domain: string, _context?: EmailFindContext): Promise<FoundEmail | null> {
    // Discovery needs a real mail domain; LinkedIn-only prospects (placeholder domain) go to the
    // providers that can resolve by profile URL or company name.
    const d = domain.trim().toLowerCase();
    if (!d || isSyntheticCaptureDomain(d)) return null;
    const { first, last } = splitName(fullName.trim());
    if (!first) return null;

    const res = await breakerFor(this.config).call(() =>
      discoverEmail(this.config, {
        firstName: first,
        lastName: last || undefined,
        domain: d,
        verify: true,
      })
    );
    if (!res.success) return null;

    const candidates = (res.candidates ?? []).filter((c) => emailDomain(c.email) === d);
    const recommended =
      res.recommendedEmail && emailDomain(res.recommendedEmail) === d ? res.recommendedEmail : undefined;
    const best =
      candidates.find((c) => c.email === recommended && ACCEPTED_DECISIONS.has(c.decision)) ??
      candidates.find((c) => ACCEPTED_DECISIONS.has(c.decision));
    if (!best) return null;

    // email-intel confidence is 0-100; PAL finders report 0-1.
    return { email: best.email, confidence: Math.max(0, Math.min(1, best.confidence / 100)) };
  }
}

/**
 * Put email-intel first in the engine's finder and verifier waterfalls when it is configured and
 * switched on (EMAIL_INTEL_ENABLED="true").
 * Mutates and returns the registry. Existing providers stay behind it as fallbacks.
 */
export function withEmailIntel(registry: ProviderRegistry, config: Env): ProviderRegistry {
  if (!isEmailIntelConfigured(config)) return registry;
  registry.emailFinders.unshift(new EmailIntelFinder(config));
  registry.emailVerifiers.unshift(new EmailIntelVerifier(config));
  return registry;
}
