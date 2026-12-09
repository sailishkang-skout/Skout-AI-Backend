import { createStubRegistry } from "./adapters/stub.js";
import { isSyntheticCaptureDomain } from "./capture-domains.js";
import { generateEmailCandidates } from "./email-patterns.js";
import {
  PHONE_SCORE_GATE,
  type AttemptLog,
  type CredentialSource,
  type EnrichField,
  type CompanyData,
  type EnrichmentInput,
  type EnrichmentOutcome,
  type FieldResult,
  type ProviderRegistry,
} from "./types.js";

/** One workbook column's own waterfall (WB2-040). `EnrichmentEngine.enrich` below is the old fixed sequence. */
export * from "./column-waterfall.js";

const DEFAULT_FIELDS: EnrichField[] = ["company", "email", "validation"];

function billingQuarters(source: CredentialSource): number {
  return source === "workspace" ? 3 : 4;
}

/** Billable Skout credits from per-step quarter totals (workspace = 3/4 rate). */
export function finalizeBillableCredits(creditQuarters: number): number {
  if (creditQuarters <= 0) return 0;
  return Math.ceil(creditQuarters / 4);
}

function providerBillingSource(provider: unknown): CredentialSource {
  const source = (provider as { credentialSource?: CredentialSource }).credentialSource;
  return source ?? "platform";
}

function finalizeCredits(creditQuarters: number): number {
  return finalizeBillableCredits(creditQuarters);
}

/**
 * EnrichmentEngine — the PAL waterfall (strategy §8 Tier 2).
 *
 *   internal_graph (cache, caller-supplied) → firmographics → find email →
 *   verify email (store only if valid) → phone (gated on lead score > 80)
 *
 * Pure: takes input + provider registry, returns structured field results and
 * a per-step attempt log. The API layer persists results to PostgreSQL and
 * deducts credits based on `creditsUsed`.
 */
export interface EnrichmentEngineOptions {
  /** Phone enrichment only runs when lead score exceeds this (default 80). */
  phoneScoreGate?: number;
}

export class EnrichmentEngine {
  private readonly phoneScoreGate: number;

  constructor(
    private readonly providers: ProviderRegistry = createStubRegistry(),
    options: EnrichmentEngineOptions = {}
  ) {
    this.phoneScoreGate = options.phoneScoreGate ?? PHONE_SCORE_GATE;
  }

  async enrich(input: EnrichmentInput): Promise<EnrichmentOutcome> {
    const fields = input.fields ?? DEFAULT_FIELDS;
    const emailQualityThreshold = input.emailQualityThreshold ?? 0;
    const results: FieldResult[] = [];
    const attempts: AttemptLog[] = [];
    let order = 0;
    let creditQuarters = 0;

    const billProvider = (provider: unknown) => {
      creditQuarters += billingQuarters(providerBillingSource(provider));
    };

    const run = async <T>(
      provider: string,
      operation: string,
      fn: () => Promise<T | null>,
      credentialSource: CredentialSource = "platform"
    ): Promise<T | null> => {
      const started = Date.now();
      order += 1;
      try {
        const value = await fn();
        attempts.push({
          order,
          provider,
          operation,
          status: value == null ? "miss" : "ok",
          latencyMs: Date.now() - started,
          credentialSource,
        });
        return value;
      } catch (err) {
        attempts.push({
          order,
          provider,
          operation,
          status: "error",
          latencyMs: Date.now() - started,
          detail: err instanceof Error ? err.message : String(err),
          credentialSource,
        });
        return null;
      }
    };

    // 0. internal_graph — caller-supplied activation cache (free, no vendor call)
    let companyFromCache = false;
    if (fields.includes("company") && input.cachedCompany) {
      order += 1;
      attempts.push({
        order,
        provider: "internal_graph",
        operation: "lookupCompany",
        status: "ok",
        latencyMs: 0,
      });
      results.push({
        field: "company",
        valueJson: input.cachedCompany,
        provider: "internal_graph",
        isPrimary: true,
      });
      companyFromCache = true;
    }

    // 1. Firmographics
    if (fields.includes("company") && !companyFromCache) {
      for (const p of this.providers.firmographics) {
        const company = await run(
          p.name,
          "fetchCompany",
          () => p.fetchCompany(input.companyDomain, input.companyName),
          providerBillingSource(p)
        );
        if (company) {
          const source = providerBillingSource(p);
          results.push({
            field: "company",
            valueJson: company,
            provider: p.name,
            isPrimary: true,
            billingSource: source,
          });
          billProvider(p);
          break;
        }
      }
    }

    // 2. Email — cached activation email, supplied input, find, or pattern-gen
    let email = input.email;
    if (!email && fields.includes("email") && input.cachedEmail) {
      order += 1;
      attempts.push({
        order,
        provider: "internal_graph",
        operation: "lookupEmail",
        status: "ok",
        latencyMs: 0,
      });
      email = input.cachedEmail;
      results.push({
        field: "email",
        value: email,
        provider: "internal_graph",
        confidence: 1,
      });
    }
    if (!email && fields.includes("email") && input.fullName) {
      const emailContext = {
        companyName: input.companyName,
        linkedinUrl: input.linkedinUrl,
      };
      let bestFound: { email: string; confidence: number; provider: string; source: CredentialSource } | null =
        null;
      for (const p of this.providers.emailFinders) {
        const found = await run(
          p.name,
          "findEmail",
          () => p.findEmail(input.fullName!, input.companyDomain, emailContext),
          providerBillingSource(p)
        );
        if (found) {
          const source = providerBillingSource(p);
          billProvider(p);
          if (!bestFound || found.confidence > bestFound.confidence) {
            bestFound = { email: found.email, confidence: found.confidence, provider: p.name, source };
          }
          if (found.confidence >= emailQualityThreshold) break;
          attempts.push({
            order: ++order,
            provider: p.name,
            operation: "quality-gate",
            status: "skipped",
            latencyMs: 0,
            detail: `confidence ${found.confidence} < threshold ${emailQualityThreshold} — trying next provider`,
          });
        }
      }
      if (bestFound) {
        email = bestFound.email;
        results.push({
          field: "email",
          value: email,
          provider: bestFound.provider,
          confidence: bestFound.confidence,
          billingSource: bestFound.source,
        });
      }
      if (!email && !isSyntheticCaptureDomain(input.companyDomain)) {
        const [candidate] = generateEmailCandidates(input.fullName, input.companyDomain);
        if (candidate) {
          email = candidate;
          results.push({ field: "email", value: email, provider: "pattern-gen", confidence: 0.4 });
        }
      }
    }

    // 3. Validation — verified-only rule: mark email primary only if it passes
    if (email && fields.includes("validation")) {
      for (const p of this.providers.emailVerifiers) {
        const verdict = await run(p.name, "verify", () => p.verify(email!), providerBillingSource(p));
        if (verdict) {
          const source = providerBillingSource(p);
          billProvider(p);
          const passes = verdict.status === "valid";
          results.push({
            field: "email_status",
            value: verdict.status,
            valueJson: verdict,
            provider: p.name,
            validationStatus: verdict.status,
            billingSource: source,
          });
          // Promote the email to primary only when verified valid.
          let emailResult = results.find((r) => r.field === "email");
          if (!emailResult && passes) {
            emailResult = {
              field: "email",
              value: email,
              provider: "activation",
              isPrimary: true,
            };
            results.push(emailResult);
          } else if (emailResult) {
            emailResult.isPrimary = passes;
          }
          if (!passes) {
            attempts.push({
              order: ++order,
              provider: p.name,
              operation: "gate",
              status: "skipped",
              latencyMs: 0,
              detail: `email not promoted (status=${verdict.status})`,
            });
          }
          break;
        }
      }
    }

    // 4. Phone — gated on lead score > 80 (strategy §6)
    if (fields.includes("phone")) {
      const companyData = results.find((r) => r.field === "company")?.valueJson as
        | CompanyData
        | undefined;
      const score = input.resolveLeadScoreForPhone
        ? await input.resolveLeadScoreForPhone(companyData)
        : (input.leadScore ?? 0);

      const gate = input.phoneScoreGate ?? this.phoneScoreGate;
      const gated = score <= gate;
      if (gated && input.bypassPhoneGate) {
        attempts.push({
          order: ++order,
          provider: "phone-gate",
          operation: "score-gate",
          status: "bypassed",
          latencyMs: 0,
          detail: `lead score ${score} <= ${gate}, bypassed by user`,
        });
      }
      if (gated && !input.bypassPhoneGate) {
        attempts.push({
          order: ++order,
          provider: "phone-gate",
          operation: "score-gate",
          status: "skipped",
          latencyMs: 0,
          detail: `lead score ${score} <= ${gate}`,
        });
        results.push({
          field: "phone",
          provider: "phone-gate",
          validationStatus: "skipped",
          valueJson: {
            reason: `Lead score ${score} must be above ${gate} for phone lookup`,
            leadScore: score,
            gate,
          },
        });
      } else if (!input.fullName) {
        attempts.push({
          order: ++order,
          provider: "phone-gate",
          operation: "name-gate",
          status: "skipped",
          latencyMs: 0,
          detail: "full name required",
        });
        results.push({
          field: "phone",
          provider: "phone-gate",
          validationStatus: "skipped",
          valueJson: { reason: "Full name is required for phone lookup" },
        });
      } else {
        for (const p of this.providers.phone) {
          const phone = await run(
            p.name,
            "fetchPhone",
            () => p.fetchPhone(input.fullName!, input.companyDomain, input.linkedinUrl, email),
            providerBillingSource(p)
          );
          if (phone) {
            const source = providerBillingSource(p);
            results.push({
              field: "phone",
              valueJson: phone,
              value: phone.mobile ?? phone.direct,
              provider: p.name,
              isPrimary: true,
              validationStatus: phone.sampleData ? "sample" : undefined,
              billingSource: source,
            });
            billProvider(p);
            break;
          }
        }
        const phoneAttempts = attempts.filter((a) => a.operation === "fetchPhone");
        if (!results.some((r) => r.field === "phone" && r.isPrimary) && phoneAttempts.length) {
          const errors = phoneAttempts.filter((a) => a.status === "error");
          const last = errors.at(-1) ?? phoneAttempts.at(-1)!;
          results.push({
            field: "phone",
            provider: last.provider,
            validationStatus: errors.length ? "error" : "miss",
            valueJson: {
              reason: last.detail ?? "Phone lookup failed",
              providersTried: phoneAttempts.map((a) => ({
                provider: a.provider,
                status: a.status,
                detail: a.detail,
              })),
            },
          });
        }
      }
    }

    return { prospectId: input.prospectId, results, attempts, creditsUsed: finalizeCredits(creditQuarters) };
  }
}
