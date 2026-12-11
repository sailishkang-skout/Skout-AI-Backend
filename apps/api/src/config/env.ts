import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";
import { applyAuthModeEnv, AUTH_MODE_DEPRECATION_WARNING } from "@skout/auth";
import { keyEncryptionProblem } from "../public-api/key-encryption.js";

const candidatePaths = [
  path.resolve(process.cwd(), ".env"),
  path.resolve(process.cwd(), ".env.local"),
  path.resolve(process.cwd(), "../.env"),
  path.resolve(process.cwd(), "../.env.local"),
  path.resolve(process.cwd(), "../../.env"),
  path.resolve(process.cwd(), "../../.env.local"),
];

if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
  for (const envPath of candidatePaths) {
    dotenv.config({ path: envPath });
  }
}

const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    PORT: z.coerce.number().default(3001),
    HOST: z.string().default("0.0.0.0"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
    SERVICE_NAME: z.string().default("skout-api"),
    /** R20 — "all" runs API and workers in one process (default); "api" or "workers" splits them. */
    SKOUT_PROCESS_ROLE: z.enum(["all", "api", "workers"]).default("all"),
    SERVICE_VERSION: z.string().optional(),
    SENTRY_DSN: z.string().optional(),
    SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0.1),
    POSTHOG_API_KEY: z.string().optional(),
    POSTHOG_HOST: z.string().default("https://us.i.posthog.com"),
    POSTHOG_PROJECT_ID: z.string().optional(),
    /** Datadog API key — ECS Fargate agent sidecar (not serverless/Lambda). */
    DD_API_KEY: z.string().optional(),
    DD_SITE: z.string().default("us5.datadoghq.com"),
    /** COPS-07: password the alerting service (GCP Cloud Monitoring, basic-auth webhook) sends; the ops alert endpoint refuses every call without it. */
    OPS_ALERT_WEBHOOK_SECRET: z.string().min(16).optional(),
    /** COPS-07: the workspace whose Admin, owner and Engineering members get operational alerts in the app. */
    OPS_ALERT_WORKSPACE_ID: z.string().uuid().optional(),
    /** COPS-15: the internal Skout workspace; only its members can hold ops:access. */
    INTERNAL_WORKSPACE_ID: z.string().uuid().optional(),
    /**
     * COPS-15 emergency switch only. The guard enforces as soon as INTERNAL_WORKSPACE_ID is set (and on
     * first start every internal member gets Ops access once); "false" drops back to logging only.
     */
    OPS_ACCESS_ENFORCED: z.enum(["true", "false"]).optional(),
    /** Early access gate for new self-signups; see config/early-access.ts for the default. */
    EARLY_ACCESS_GATE_ENABLED: z.enum(["true", "false"]).optional(),
    TRUST_PROXY: z
      .string()
      .optional()
      .transform((v) => {
        if (v === "true" || v === "1") return true;
        if (v === "false" || v === "0") return false;
        return process.env.NODE_ENV === "production";
      }),
    /**
     * Bearer token for GET /api/v1/metrics. When set, scrapes must send `Authorization: Bearer <token>`.
     * In production without it, /metrics answers 404 so internal counters are never public.
     */
    METRICS_TOKEN: z.string().min(16).optional(),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(200),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    REQUEST_BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(1_048_576),
    DATABASE_URL: z.string().url().optional(),
    DATABASE_HOST: z.string().optional(),
    DATABASE_PORT: z.coerce.number().optional(),
    DATABASE_NAME: z.string().default("skout"),
    DATABASE_USER: z.string().default("skout"),
    DATABASE_PASSWORD: z.string().optional(),
    REDIS_URL: z.string().default("redis://localhost:6379"),
    CORS_ORIGIN: z
      .string()
      .default("http://localhost:3000")
      .transform((val) => val.split(",").map((s) => s.trim())),
    /** Emails allowed to edit/approve the shared regional-brief layers (global/region/country/industry).
     * Empty by default — no one has platform-admin access until explicitly configured. */
    PLATFORM_ADMIN_EMAILS: z
      .string()
      .default("")
      .transform((val) =>
        val
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      ),
    CLERK_SECRET_KEY: z.string().optional(),
    CLERK_PUBLISHABLE_KEY: z.string().optional(),
    /** Clerk session JWT `iss` (Frontend API URL) — AUTH-ADI-03 / AUTH-BE-03 issuer allowlist. */
    CLERK_JWT_ISSUER: z.string().url().optional(),
    /** SAML configuration for in-house SSO implementation (AUTH-BE-24) */
    SAML_ISSUER: z.string().default("https://www.skoutai.io/app"),
    SAML_AUDIENCE: z.string().default("https://www.skoutai.io/app"),
    /** Public API origin for SAML callbacks; falls back to API_PUBLIC_URL. */
    API_URL: z.string().optional(),
    /**
     * Auth runtime mode (AUTH-BE-06). When unset, derived from AUTH_STUB + CLERK_SECRET_KEY
     * for backward compatibility until AUTH-ADI-08 sets this in ECS.
     */
    AUTH_MODE: z.enum(["clerk", "stub", "custom", "dual"]).optional(),
    /**
     * AUTH-BE-19 — accepted issuers for dual-verify (e.g. "clerk", "skout", or "clerk,skout").
     * When unset, derived from AUTH_MODE.
     */
    AUTH_ACCEPTED_ISSUERS: z.string().optional(),
    /** Own-auth signing material (AUTH-ADI-09 / AUTH-BE-12) — required when AUTH_MODE is custom or dual. */
    /** RS256 private key, PKCS8 PEM. Generate locally with scripts/generate-local-auth-keys.mjs. */
    AUTH_JWT_PRIVATE_KEY: z.string().optional(),
    /** kid of AUTH_JWT_PRIVATE_KEY — must have a matching entry in AUTH_JWT_PUBLIC_KEY_SET. */
    AUTH_JWT_KID: z.string().optional(),
    /** JWKS JSON (string) — current signing public key plus any previous key kept during rotation. */
    AUTH_JWT_PUBLIC_KEY_SET: z.string().optional(),
    /** When true, skip JWT and use stub user (local only; never set in prod). */
    AUTH_STUB: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    /** Default email for stub auth when no x-stub-user-email header is sent. */
    AUTH_STUB_EMAIL: z.string().email().optional(),
    /**
     * §5.1 / §11.1 (Enterprise Completion Plan) — feature flag for @skout/auth's
     * enforcePermission(). Defaults OFF: real users currently have zero
     * workspace_member_roles rows in every environment this session can reach, because
     * backfill-rbac.ts has never been run here — enforcing before that backfill runs would
     * deny every request outright. Flip this only after running the backfill in that
     * environment. While off, denials still run in shadow mode (logged, not blocking) at
     * every wired call site.
     */
    RBAC_ENFORCEMENT_ENABLED: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    /**
     * §5 / §7.1 — base URL for apps/crm internal API (e.g. http://crm:3002).
     * When set with INTERNAL_SERVICE_TOKEN, selected api→crm reads use HTTP instead of SQL.
     */
    CRM_INTERNAL_BASE_URL: z.string().url().optional(),
    INTERNAL_SERVICE_TOKEN: z.string().min(16).optional(),
    /**
     * §11.1 — HMAC signing secret for step-up re-authentication tokens (@skout/auth's
     * step-up.ts). Required for POST /api/v1/auth/step-up to issue tokens and for
     * assertStepUp() to verify them; unset disables step-up issuance (the endpoint returns 503)
     * rather than falling back to an unsigned/insecure check.
     */
    STEP_UP_SIGNING_SECRET: z.string().min(16).optional(),
    /**
     * Feature flag, default OFF — same safe-rollout pattern as RBAC_ENFORCEMENT_ENABLED above.
     * Gates whether step-up-eligible routes (identity-merge resolve/reverse) actually require a
     * fresh x-reauth-token to proceed, vs. accepting one opportunistically without requiring it
     * yet. Requires STEP_UP_SIGNING_SECRET to be set — flip both together.
     */
    STEP_UP_ENFORCEMENT_ENABLED: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    /**
     * §5.1 / §16 — when true, sequence enrollment requires an active email consent record
     * for each prospect (ConsentService.hasActive). Default OFF so workspaces without
     * consent capture yet are not locked out of outreach; flip after consent UI/API adoption.
     */
    CONSENT_ENFORCEMENT_ENABLED: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    /**
     * Shared secret for the static-auth admin data-import page (/admin/import in the
     * frontend). When set, requests to /api/v1/import/* may authenticate with
     * `Authorization: Bearer admin_<this value>` instead of a Clerk JWT. Scoped to
     * import routes only — never treated as a general-purpose API credential.
     * Leave unset to disable this auth path entirely.
     */
    ADMIN_IMPORT_SECRET: z.string().min(16).optional(),
    /** Workspace that admin-imported rows are activated into. Required if ADMIN_IMPORT_SECRET is set. */
    ADMIN_IMPORT_WORKSPACE_ID: z.string().uuid().optional(),
    /** When true, skip business-hours check and send emails immediately (testing only). */
    BYPASS_BUSINESS_HOURS: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    EXPORTS_BUCKET: z.string().optional(),
    /** Contract PDFs (POST /contracts/documents). Falls back to EXPORTS_BUCKET, then a local dir in dev. */
    CONTRACTS_BUCKET: z.string().optional(),
    /** First admin, created once at startup if the email has no password yet (SOPS env only). */
    BOOTSTRAP_ADMIN_EMAIL: z.string().email().optional(),
    BOOTSTRAP_ADMIN_PASSWORD: z.string().min(1).optional(),
    BOOTSTRAP_ADMIN_NAME: z.string().max(120).optional(),
    SCRAPE_BUCKET: z.string().optional(),
    S3_ENDPOINT: z.string().optional(),
    S3_FORCE_PATH_STYLE: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    OPENSEARCH_URL: z.string().optional(),
    OPENSEARCH_USERNAME: z.string().optional(),
    OPENSEARCH_PASSWORD: z.string().optional(),
    OPENSEARCH_INDEX: z.string().default("prospects"),
    /** In-memory demo corpus size when OpenSearch is unavailable. */
    DEMO_CORPUS_SIZE: z.coerce.number().int().positive().default(5300),
    /** Credits charged per search page (cache miss only). */
    SEARCH_CREDIT_COST: z.coerce.number().int().min(0).default(1),
    /** Redis TTL for cached search result pages. */
    SEARCH_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(300),
    /** Redis TTL for cached prospect-by-ID (drawer) results. */
    PROSPECT_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(60),
    /** Redis TTL for cached smart-list run results. */
    SMART_LIST_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(120),
    CLICKHOUSE_URL: z.string().optional(),
    AI_SERVICE_URL: z.string().optional(),
    EMAIL_INTEL_SERVICE_URL: z.string().optional(),
    EMAIL_INTEL_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
    /** Discover runs multiple SMTP checks — allow a longer upstream timeout than verify. */
    EMAIL_INTEL_DISCOVER_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),
    /**
     * Master switch for every call to the in-house Email Intelligence service (enrichment
     * waterfalls, workbooks, list/contact verify, send-eligibility, discover, public API). Off by
     * default until it has a host that can reach port 25: on GCP every SMTP check hangs to its
     * timeout (~75s per Find email). While off, the service counts as not configured and callers
     * use their fallbacks. Set "true" once it is hosted where SMTP works.
     */
    EMAIL_INTEL_ENABLED: z.enum(["true", "false"]).optional(),
    /** n8n / external callers of /api/v1/email-intel/* (header x-api-key). */
    EMAIL_INTEL_EXTERNAL_API_KEY: z.string().optional(),
    /**
     * Default workspace UUID for Email-Intel → canonical evidence ingest when using
     * EMAIL_INTEL_EXTERNAL_API_KEY. Override per-request with `x-skout-workspace-id`.
     */
    EVIDENCE_INGEST_DEFAULT_WORKSPACE_ID: z.string().uuid().optional(),
    /** Warm-Up Tool CloudMap URL (e.g. http://warmup-tool.<ns>:3010). */
    WARMUP_TOOL_SERVICE_URL: z.string().optional(),
    WARMUP_TOOL_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    /** Platform provisioning Bearer for POST /api/v1/internal/provision-tenant. */
    WARMUP_TOOL_PLATFORM_PROVISIONING_KEY: z.string().optional(),
    /** OpenRouter API key (preferred). Also accepts OPEN_ROUTER_API_KEY via transform. */
    OPENROUTER_API_KEY: z.string().optional(),
    OPEN_ROUTER_API_KEY: z.string().optional(),
    /**
     * Legacy / alternate slot for the LLM key (SkoutDev/openai). Used as fallback when
     * OPENROUTER_API_KEY is missing or still the CDK placeholder.
     */
    OPENAI_API_KEY: z.string().optional(),
    OPENCORPORATES_API_KEY: z.string().optional(),
    OPENCORPORATES_BASE_URL: z.string().default("https://api.opencorporates.com/v0.4"),
    SEC_EDGAR_BASE_URL: z.string().default("https://efts.sec.gov/LATEST/search-index"),
    LINKEDIN_ACCOUNTS_JSON: z.string().optional(),
    /** Unipile DSN (e.g. https://api1.unipile.com:13111) for LinkedIn sequence sends. */
    UNIPILE_DSN: z.string().url().optional(),
    UNIPILE_API_KEY: z.string().optional(),
    INTEGRATION_ENCRYPTION_KEY: z.string().min(16).optional(),
    /** Previous key retained during rotate-integration-encryption-key cutover. */
    INTEGRATION_ENCRYPTION_KEY_PREVIOUS: z.string().min(16).optional(),
    /** HMAC secret for signed tracking/unsubscribe tokens. Falls back to INTEGRATION_ENCRYPTION_KEY. */
    TRACKING_SIGNING_SECRET: z.string().optional(),
    // --- AUTH-BE-12 own-auth token service (Clerk migration, dark until AUTH-BE-19). ---
    AUTH_JWT_ISSUER: z.string().default("https://auth.skoutai.io"),
    AUTH_JWT_AUDIENCE: z.string().default("skout-api"),
    /** AUTH-BE-13 — pepper mixed into refresh-token hashes (name from AUTH-ADI-09). Refresh
     *  tokens are already >=256-bit random, so this isn't load-bearing for guessing resistance —
     *  it's a second factor an attacker needs even if the DB (token_hash column) leaks alone. */
    AUTH_REFRESH_TOKEN_PEPPER: z.string().optional(),
    /**
     * AUTH-BE-14 — master switch for the own-auth core endpoints (signup/login/refresh/
     * logout/logout-all/me). Default OFF (§3 ground rule: feature flags default to today's
     * behavior) — with it off every route under /api/v1/auth/* (except the pre-existing
     * /auth/step-up) returns 404, so this can ship dark before Clerk is touched.
     */
    AUTH_CUSTOM_ENABLED: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    /**
     * AUTH-BE-22 — login method `POST /auth/discover` returns for any email with no
     * auth_login_cohorts row. Defaults to "clerk" (today's behavior); flipped per environment as
     * the cohort rollout progresses.
     */
    AUTH_DISCOVERY_DEFAULT_METHOD: z
      .enum(["clerk", "password", "google", "microsoft", "sso"])
      .default("clerk"),
    // --- Enrichment provider API keys (PAL). Optional: stub adapters are used
    //     for any capability whose key is absent. ---
    HUNTER_API_KEY: z.string().optional(),
    MILLIONVERIFIER_API_KEY: z.string().optional(),
    ZEROBOUNCE_API_KEY: z.string().optional(),
    NEVERBOUNCE_API_KEY: z.string().optional(),
    PDL_API_KEY: z.string().optional(),
    REVENUEBASE_API_KEY: z.string().optional(),
    EXPLORIUM_API_KEY: z.string().optional(),
    CORESIGNAL_API_KEY: z.string().optional(),
    DATAGMA_API_KEY: z.string().optional(),
    KASPR_API_KEY: z.string().optional(),
    LUSHA_API_KEY: z.string().optional(),
    CONTACTOUT_API_KEY: z.string().optional(),
    WIZA_API_KEY: z.string().optional(),
    // Most people one search may pull in total. Beyond the free first 30 each person costs a
    // provider credit, so this bounds spend per search. 0 turns deeper pages off (30 max).
    WIZA_DEEP_SEARCH_MAX: z.coerce.number().int().min(0).max(500).default(100),
    COGNISM_API_KEY: z.string().optional(),
    // --- Enrichment provider base URLs (override per environment / sandbox). ---
    HUNTER_BASE_URL: z.string().default("https://api.hunter.io/v2"),
    MILLIONVERIFIER_BASE_URL: z.string().default("https://api.millionverifier.com/api/v3"),
    ZEROBOUNCE_BASE_URL: z.string().default("https://api.zerobounce.net/v2"),
    NEVERBOUNCE_BASE_URL: z.string().default("https://api.neverbounce.com/v4"),
    PDL_BASE_URL: z.string().default("https://api.peopledatalabs.com/v5"),
    REVENUEBASE_BASE_URL: z.string().default("https://api.revenuebase.ai"),
    EXPLORIUM_BASE_URL: z.string().default("https://api.explorium.ai/v1"),
    CORESIGNAL_BASE_URL: z.string().default("https://api.coresignal.com/cdapi/v2"),
    DATAGMA_BASE_URL: z.string().default("https://gateway.datagma.net/api/ingress"),
    KASPR_BASE_URL: z.string().default("https://api.developers.kaspr.io"),
    LUSHA_BASE_URL: z.string().default("https://api.lusha.com"),
    CONTACTOUT_BASE_URL: z.string().default("https://api.contactout.com"),
    WIZA_BASE_URL: z.string().default("https://wiza.co"),
    COGNISM_BASE_URL: z.string().default("https://app.cognism.com/api"),
    HUBSPOT_CLIENT_ID: z.string().optional(),
    HUBSPOT_CLIENT_SECRET: z.string().optional(),
    /**
     * "true" asks HubSpot for permission to read companies when someone connects (WB2-023). Set it only after the
     * HubSpot app lists crm.objects.companies.read and crm.schemas.companies.read as optional scopes.
     */
    HUBSPOT_COMPANY_SCOPES: z.enum(["true", "false"]).optional(),
    /** Ask HubSpot to let Workbooks push companies (WB2-064). Set only once the app lists the scope. */
    HUBSPOT_COMPANY_WRITE_SCOPES: z.enum(["true", "false"]).optional(),
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    /**
     * WB2-025: Google Sheets import. A separate OAuth client in its own Google Cloud project, so that revoking it does
     * not also revoke Calendar or mailbox access. The redirect defaults to the app's /settings/google-sheets page.
     */
    GOOGLE_SHEETS_CLIENT_ID: z.string().optional(),
    GOOGLE_SHEETS_CLIENT_SECRET: z.string().optional(),
    GOOGLE_SHEETS_REDIRECT_URI: z.string().url().optional(),
    /** AUTH-ADI-09 / AUTH-BE-16 — dedicated Google OAuth credentials for login */
    GOOGLE_OAUTH_CLIENT_ID: z.string().optional(),
    GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional(),
    GOOGLE_OAUTH_REDIRECT_URI: z.string().url().optional(),
    MICROSOFT_CLIENT_ID: z.string().optional(),
    MICROSOFT_CLIENT_SECRET: z.string().optional(),
    /**
     * AUTH-BE-16 (Microsoft, ADR-0007 D7) — dedicated Microsoft OAuth app for *login* only.
     * Never falls back to MICROSOFT_CLIENT_* (the inbox/warm-up app). The app registration must
     * emit the `email` and `xms_edov` optional ID-token claims (see microsoft-auth.service.ts).
     */
    MICROSOFT_OAUTH_CLIENT_ID: z.string().optional(),
    MICROSOFT_OAUTH_CLIENT_SECRET: z.string().optional(),
    MICROSOFT_OAUTH_REDIRECT_URI: z.string().url().optional(),
    /** "common" (any work/school or personal account), "organizations", or a tenant GUID. */
    MICROSOFT_OAUTH_TENANT: z.string().default("common"),
    /** Razorpay checkout (optional — beta top-up remains when unset). */
    RAZORPAY_KEY_ID: z.string().optional(),
    RAZORPAY_KEY_SECRET: z.string().optional(),
    RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
    /**
     * Payment links in currencies other than INR need international payments enabled on the
     * Razorpay account (KYC). "true" turns them on; unset means on outside production, off in it.
     */
    PAYMENTS_INTERNATIONAL_ENABLED: z.enum(["true", "false"]).optional(),
    /** COPS-08: signs the events posted to the mock e-sign provider. Development and tests only. */
    ESIGN_MOCK_WEBHOOK_SECRET: z.string().min(16).optional(),
    /** COPS-08 DocuSeal (the e-sign provider). With an API key set, DocuSeal replaces the mock. */
    DOCUSEAL_API_KEY: z.string().min(1).optional(),
    /** https://api.docuseal.com (global) or https://api.docuseal.eu, by the account's region. */
    DOCUSEAL_BASE_URL: z.string().url().default("https://api.docuseal.com"),
    /** The HMAC signing secret (whsec_...), or the value of the secret header when DOCUSEAL_WEBHOOK_HEADER is set. */
    DOCUSEAL_WEBHOOK_SECRET: z.string().min(16).optional(),
    /** Name of the secret header configured in DocuSeal; unset means HMAC (X-Docuseal-Signature). */
    DOCUSEAL_WEBHOOK_HEADER: z.string().min(1).optional(),
    /** JSON array of { id, label, credits, amountInr }. */
    RAZORPAY_CREDIT_PACKS_JSON: z.string().optional(),
    /** Prefix for per-workspace CRM OAuth secrets in AWS Secrets Manager. */
    CRM_SECRETS_PREFIX: z.string().default("SkoutDev/crm"),
    /**
     * Where per-workspace CRM OAuth tokens live: `aws` = AWS Secrets Manager (default),
     * `inline` = AES-encrypted in the connection row's credentials_ref (no AWS dependency).
     */
    CRM_CREDENTIALS_BACKEND: z.enum(["aws", "inline"]).default("aws"),
    /** When true, store CRM OAuth tokens in local `.crm-secrets/` instead of AWS. */
    CRM_CREDENTIALS_LOCAL: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    AWS_REGION: z.string().optional(),
    /** Public API base URL for OAuth callbacks (e.g. https://alb.example.com). */
    API_PUBLIC_URL: z.string().optional(),
    /** Frontend origin for post-OAuth redirects. Defaults to first CORS_ORIGIN. */
    FRONTEND_URL: z.string().optional(),
    /** Base URL used in invite-accept links (defaults to FRONTEND_URL). */
    INVITE_BASE_URL: z.string().optional(),
    /** CustomerOps app origin (e.g. https://ops-stg.skoutai.io) for staff invites sent from it. */
    COPS_APP_URL: z.string().optional(),
    /** From-address for transactional emails (invites, OTP). */
    SES_FROM_EMAIL: z.string().default("noreply@skoutai.io"),
    /** AWS SES SMTP credentials. When SMTP_HOST absent, emails are logged only. */
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().default(587),
    SMTP_USERNAME: z.string().optional(),
    SMTP_PASSWORD: z.string().optional(),
    /** Resend (transactional email, decided 2026-10-06). Used when set; SMTP is the fallback. */
    RESEND_API_KEY: z.string().optional(),
    RESEND_FROM: z.string().optional(),
    /** COPS-05: Svix signing secret (whsec_...) of the Resend webhook for onboarding email events. */
    RESEND_WEBHOOK_SECRET: z.string().optional(),
    // --- Enrichment tunables. ---
    ENRICHMENT_REQUEST_TIMEOUT_MS: z.coerce.number().default(8000),
    ENRICHMENT_PHONE_SCORE_GATE: z.coerce.number().default(80),
    ENRICHMENT_AI_TIMEOUT_MS: z.coerce.number().default(15000),
    // --- ENR-06: release gate. ---
    /**
     * "general" makes LinkedIn enrichment available to every workspace; "internal" limits
     * production access to workspaces with the `enrichment.internal_access` entitlement.
     */
    ENRICHMENT_RELEASE_STAGE: z.enum(["internal", "general"]).default("general"),
    /** Reference of the recorded Legal/Product approval (ticket or document id). */
    ENRICHMENT_LEGAL_APPROVAL_REF: z.string().optional(),
    // --- ENR-05: evidence campaigns. ---
    /**
     * Outside production, an evidence-campaign email is sent only to these addresses or
     * `@domain`s (comma-separated). Empty = campaigns send nothing outside production.
     */
    ENRICHMENT_CAMPAIGN_SANDBOX_RECIPIENTS: z.string().optional(),
    // --- ENR-04: provider enrichment jobs. ---
    /**
     * Comma-separated provider ids background enrichment may call in this environment (e.g.
     * "unipile"). A provider must also be approved in provider-policy.ts. Empty = none.
     */
    ENRICHMENT_PERMITTED_PROVIDERS: z.string().optional(),
    /** One provider profile request may take this long before it counts as a failed attempt. */
    ENRICHMENT_PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    /** Base URL for Unipile API v2 when it differs from the account DSN (UNIPILE_DSN). */
    UNIPILE_V2_BASE_URL: z.string().url().optional(),
    /**
     * Runs provider jobs through their whole lifecycle without calling a provider: only the
     * submitted URL is recorded and no profile field is created. Ignored in production.
     */
    LINKEDIN_ENRICHMENT_TEST_MODE: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    // --- Signal stacking score (D5) — tunable until real conversion data can calibrate these. ---
    SIGNAL_STACK_DEFAULT_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.6),
    SIGNAL_STACK_RECENCY_HALF_LIFE_DAYS: z.coerce.number().positive().default(14),
    SIGNAL_STACK_RECENCY_FLOOR: z.coerce.number().min(0).max(1).default(0.05),
    SIGNAL_STACK_MULTIPLIER_2_TYPES: z.coerce.number().min(1).default(1.3),
    SIGNAL_STACK_MULTIPLIER_3_TYPES: z.coerce.number().min(1).default(1.6),
    SIGNAL_STACK_DECISION_MAKER_MULTIPLIER: z.coerce.number().min(1).default(1.25),
    SIGNAL_STACK_SCORE_SCALE: z.coerce.number().positive().default(35),
    // --- Inbox rotation / health thresholds. ---
    INBOX_BOUNCE_RATE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.05),
    INBOX_SPAM_RATE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.01),
    INBOX_MIN_SENT_BEFORE_HEALTH_CHECK: z.coerce.number().int().positive().default(20),
    // --- Sending domain warmup. ---
    WARMUP_MAX_DAYS: z.coerce.number().int().positive().default(30),
    WARMUP_MAX_DAILY_LIMIT: z.coerce.number().int().positive().default(200),
    // --- DNSBL blacklist monitoring. ---
    DNSBL_CHECK_INTERVAL_HOURS: z.coerce.number().int().positive().default(6),
    DNS_RESOLVER_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
    // --- R20.2 — click-to-call + SMS (Twilio or Telnyx). All optional until configured. ---
    /** When true and Twilio creds exist, use Twilio; otherwise fall back to Telnyx when configured. */
    TWILIO_ENABLED: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    TWILIO_ACCOUNT_SID: z.string().optional(),
    TWILIO_AUTH_TOKEN: z.string().optional(),
    /** The Twilio number used as callerId for both legs of a bridged call. */
    TWILIO_PHONE_NUMBER: z.string().optional(),
    /** Publicly reachable base URL Twilio calls back for TwiML + status (defaults to API_PUBLIC_URL). */
    TWILIO_WEBHOOK_BASE_URL: z.string().optional(),
    /** Telnyx API key (v2 Bearer auth). Used when TWILIO_ENABLED is false. */
    TELNYX_API_KEY: z.string().optional(),
    /** Telnyx number used as callerId for bridged calls and outbound SMS. */
    TELNYX_PHONE_NUMBER: z.string().optional(),
    /** Telnyx TeXML application / connection ID for outbound calls. */
    TELNYX_CONNECTION_ID: z.string().optional(),
    /** Optional messaging profile attached to newly ordered numbers (SMS/MMS). */
    TELNYX_MESSAGING_PROFILE_ID: z.string().optional(),
    /** Optional alias for TWILIO_WEBHOOK_BASE_URL (Telnyx TeXML + status callbacks). */
    TELECOM_WEBHOOK_BASE_URL: z.string().optional(),
    // --- R16.2 — meeting-bot vendor (Recall.ai / Fireflies.ai — vendor TBD). All optional. ---
    MEETING_BOT_PROVIDER: z.enum(["recall", "fireflies"]).optional(),
    MEETING_BOT_API_KEY: z.string().optional(),
    /** Shared secret to validate inbound meeting-bot webhooks (transcript/summary delivery). */
    MEETING_BOT_WEBHOOK_SECRET: z.string().optional(),
    // R22.1 — Apollo.io import is workspace-scoped BYOK (Settings → Integrations), not a
    // platform env var: each workspace pulls from its own Apollo account, so a shared platform
    // key wouldn't make sense the way TWILIO_*/MEETING_BOT_* platform keys do.
    // --- Smart list auto-refresh (R10.2). ---
    SMART_LIST_REFRESH_SWEEP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(15),
    // --- GTM-learning cross-tab aggregation (§8.15 SP-10). ---
    GTM_LEARNING_SWEEP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(30),
    // --- Task/sequence/draft reminders (R17.2). ---
    REMINDER_SWEEP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(15),
    /** How many hours before (task/sequence step due) or after (draft created) something is
     * considered "needs a reminder". */
    REMINDER_LEAD_HOURS: z.coerce.number().int().positive().default(24),
    // --- R17.3 signal-triggered SDR alerts. ---
    /** How often the alert-sweep worker matches newly-recorded signals against alert_rules. */
    ALERT_SWEEP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(5),
    // --- SS-08 signal -> activation-rule automated trigger. ---
    /** How often the activation-sweep worker matches newly-recorded signals against activation_rules
     * (enroll_sequence / add_to_list / activate) — the real-time counterpart to the manual
     * "score list" path that previously was the only thing that fired activation_rules. */
    SIGNAL_ACTIVATION_SWEEP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(5),
    /** 0-1 floor on a signal's own stack-weight (confidence * strength * recency) before the
     * activation-sweep worker emits a `signal.high_strength` Dexter event for it. Separate from
     * any activation_rules.min_signal_strength — this gates plan proposals, not enrollments. */
    DEXTER_SIGNAL_TRIGGER_MIN_STRENGTH: z.coerce.number().min(0).max(1).default(0.6),
    /** How often the digest worker batches pending digest-preference notifications into one email. */
    ALERT_DIGEST_SWEEP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(1440),
    // --- 8.15 scheduled report delivery. ---
    /** How often the delivery-sweep worker checks for report_schedules due to send. */
    REPORT_DELIVERY_SWEEP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(60),
    // --- R18.1 engagement-decay risk flag. ---
    /** How often the risk-decay sweep re-evaluates activated prospects. */
    RISK_DECAY_SWEEP_INTERVAL_HOURS: z.coerce.number().int().positive().default(24),
    /** No opens/replies/activity for this many days -> engagement_decay signal. */
    RISK_DECAY_INACTIVITY_DAYS: z.coerce.number().int().positive().default(21),
    // --- §8.12 CRM Intelligence retention signals (SS-02): disengagement / renewal-risk / expansion. ---
    /** How often the retention-signals sweep re-evaluates every workspace's accounts/deals. */
    RETENTION_SIGNALS_SWEEP_INTERVAL_HOURS: z.coerce.number().int().positive().default(24),
    /** No activity (company + its deals + its contacts) for this many days -> disengagement flag. */
    RETENTION_DISENGAGEMENT_INACTIVITY_DAYS: z.coerce.number().int().positive().default(30),
    /** A won deal's contractEndDate within this many days (including already past) -> renewal-risk candidate. */
    RETENTION_RENEWAL_WINDOW_DAYS: z.coerce.number().int().positive().default(60),
    /** How far back a reply/meeting still counts as a "recent positive signal" for renewal risk. */
    RETENTION_POSITIVE_SIGNAL_LOOKBACK_DAYS: z.coerce.number().int().positive().default(30),
    /** How far back a hiring/funding-shaped signal still counts as a fresh expansion opportunity. */
    RETENTION_EXPANSION_LOOKBACK_DAYS: z.coerce.number().int().positive().default(14),
    // --- §5.2 identity-merge candidate discovery. ---
    /** How often the discovery worker scans for probable-duplicate company/contact pairs and
     * writes identity_merge_proposals rows for a human to review — see identity-merge.service.ts.
     * Never auto-merges anything; this only closes the "scoring function exists but nothing
     * calls it" gap by generating the candidates a reviewer sees in the merge-review UI. */
    IDENTITY_MERGE_DISCOVERY_INTERVAL_HOURS: z.coerce.number().int().positive().default(24),
    // --- §11.3 anomaly detection PoC — bounce-rate spike (ADI-07). ---
    /** How often the sweep compares each workspace's last-24h bounce rate to its 7-day baseline. */
    BOUNCE_ANOMALY_SWEEP_INTERVAL_HOURS: z.coerce.number().int().positive().default(6),
    /** Minimum outbound sends in BOTH the recent (24h) and baseline (7d) windows before a rate is
     * trusted enough to compare — avoids flagging a 1-of-2 bounce as a "spike". */
    BOUNCE_ANOMALY_MIN_SENT: z.coerce.number().int().positive().default(20),
    /** Recent-vs-baseline bounce-rate delta (0-1 scale, e.g. 0.15 = 15 percentage points) that
     * crosses from "normal variance" to "spike, open an incident". */
    BOUNCE_ANOMALY_SPIKE_DELTA: z.coerce.number().min(0).max(1).default(0.15),
    // --- §8.12 CRM sync checkpoint + push-back (ADI-10). ---
    /** How often the outbound-write worker drains pending crm_outbound_writes rows. */
    CRM_OUTBOUND_WRITE_SWEEP_INTERVAL_MINUTES: z.coerce.number().int().positive().default(5),
    /** COPS-09: how often the poll worker looks for CRM connections whose poll interval has passed. */
    CRM_SYNC_POLL_SWEEP_INTERVAL_MINUTES: z.coerce.number().int().positive().max(59).default(5),

    // --- Public API (PAPI-002, PRD public-api §7.6/§9). Off until the plugin ships. ---
    /** Global switch for /api/public/v1. "true" also requires API_KEY_PEPPER. */
    PUBLIC_API_ENABLED: z.enum(["true", "false"]).default("false"),
    /** HMAC pepper for public API keys (KEY-4): 32+ random bytes, e.g. `openssl rand -base64 32`. Secret store only. */
    API_KEY_PEPPER: z.string().optional(),
    /**
     * Security review F-6: encrypts the stored copy of each key, used to check signed requests. 32 random bytes,
     * base64 (`openssl rand -base64 32`); never the pepper, never derived from it. Secret store only.
     * Rotation: runbook 7 in docs/runbooks/public-api.md.
     */
    API_KEY_ENCRYPTION_KEY: z.string().optional(),
    API_KEY_ENCRYPTION_KEY_VERSION: z.coerce.number().int().min(1).optional(),
    /** Only while rotating: "<version>:<base64 key>" of the key being retired. */
    API_KEY_ENCRYPTION_KEY_PREVIOUS: z.string().optional(),
    PUBLIC_API_BASE_URL: z.string().url().default("https://www.skoutai.io/api/public/v1"),
    /** RL-2: per-key burst (per second) and sustained (per minute) limits; batch endpoints per minute. */
    PUBLIC_API_RATE_PER_SECOND: z.coerce.number().int().positive().default(10),
    PUBLIC_API_RATE_PER_MINUTE: z.coerce.number().int().positive().default(600),
    PUBLIC_API_BATCH_RATE_PER_MINUTE: z.coerce.number().int().positive().default(10),
    /** RL-3: failed authentications per IP per minute on /api/public/*, then a block of this many minutes. */
    PUBLIC_API_FAILED_AUTH_PER_MINUTE: z.coerce.number().int().positive().default(20),
    PUBLIC_API_FAILED_AUTH_BLOCK_MINUTES: z.coerce.number().int().positive().default(15),
    /** RL-5 / RL-6: per-key daily quotas (verifications, search results). */
    PUBLIC_API_VERIFY_DAILY_QUOTA: z.coerce.number().int().positive().default(5000),
    PUBLIC_API_SEARCH_DAILY_QUOTA: z.coerce.number().int().positive().default(10000),
    /** KEY-10: active keys per workspace. */
    PUBLIC_API_MAX_ACTIVE_KEYS: z.coerce.number().int().positive().default(10),
    /** CRED-8: low-balance alert threshold in credits. */
    PUBLIC_API_LOW_BALANCE_THRESHOLD: z.coerce.number().int().nonnegative().default(100),
    /**
     * PAPI-094: what one credit earns, in USD millionths, for the search margin on the abuse dashboard.
     * Default $0.07, the 500-credit pack ($35) from the PRD's pricing handoff.
     */
    PUBLIC_API_CREDIT_VALUE_USD_MICROS: z.coerce.number().int().positive().default(70_000),
    /** PAPI-094: a key only counts as spiking with at least this many requests in 24 hours. */
    PUBLIC_API_SPIKE_MIN_REQUESTS: z.coerce.number().int().positive().default(100),
    // PAPI-043: secret for the opaque public ids (per_, com_, ...). Customers store these ids, so keep it
    // stable. Unset = derived from API_KEY_PEPPER (then rotating the pepper would also change every id).
    PUBLIC_API_ID_SECRET: z.string().min(32).optional(),
    // PAPI-013: what each data-provider call costs Skout, in USD millionths, keyed "provider:operation",
    // e.g. {"wiza:search":{"perCall":0,"perUnit":20000}}. Unset entries record cost_micros = null.
    PROVIDER_UNIT_COSTS_JSON: z.string().optional(),
    /** Workbooks V2 runs: calls a minute allowed to each provider credential (WB2-050). */
    WORKBOOK_PROVIDER_RATE_PER_MINUTE: z.coerce.number().int().min(1).default(300),
    /** JSON overrides by provider id, e.g. {"hunter":15}. */
    WORKBOOK_PROVIDER_RATE_LIMITS: z.string().optional(),
    /**
     * Workbook runs hold credits in the shared reservation table. Outside production they always may. In production
     * only with "shared" here; without it no run that spends Data Credits can start. Set it in production only with the
     * billing owner's approval and after the checks in docs/api/workbooks-v2-billing.md.
     */
    WORKBOOK_CREDIT_HOLDS: z.preprocess((v) => (v === "" ? undefined : v), z.enum(["shared"]).optional()),
    /** The day Workbooks V2 became generally available, YYYY-MM-DD (UTC). Unset: not yet. Starts the six months after which the old workbooks may be removed (WB2-102). */
    WORKBOOKS_V2_GA_DATE: z
      .string()
      .regex(/^$|^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD")
      .refine((v) => !v || new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), "not a date")
      .optional(),
  })
  .superRefine((data, ctx) => {
    // PAPI-002: never run the public API without a real pepper. Base64 of 32 bytes is 44 characters.
    if (data.PUBLIC_API_ENABLED === "true") {
      const pepper = data.API_KEY_PEPPER?.trim() ?? "";
      if (pepper.length < 43 || /^(replace-me|changeme)$/i.test(pepper)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["API_KEY_PEPPER"],
          message: "PUBLIC_API_ENABLED=true needs API_KEY_PEPPER with 32+ random bytes (e.g. `openssl rand -base64 32`)",
        });
      }
    }
    // F-6: the key that encrypts stored API keys. Required with the public API on, and checked whenever it is set.
    if (data.PUBLIC_API_ENABLED === "true" || data.API_KEY_ENCRYPTION_KEY || data.API_KEY_ENCRYPTION_KEY_PREVIOUS) {
      const problem = keyEncryptionProblem(data);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["API_KEY_ENCRYPTION_KEY"], message: problem });
    }
  })
  .transform((data) => {
    let next = data;
    if (!data.DATABASE_URL && data.DATABASE_HOST && data.DATABASE_PASSWORD) {
      const port = data.DATABASE_PORT ?? 5432;
      next = {
        ...data,
        DATABASE_URL: `postgresql://${data.DATABASE_USER}:${encodeURIComponent(data.DATABASE_PASSWORD)}@${data.DATABASE_HOST}:${port}/${data.DATABASE_NAME}`,
      };
    }
    if (!next.API_URL && next.API_PUBLIC_URL) {
      next = { ...next, API_URL: next.API_PUBLIC_URL };
    }
    if (!next.FRONTEND_URL && next.CORS_ORIGIN[0]) {
      next = { ...next, FRONTEND_URL: next.CORS_ORIGIN[0] };
    }
    if (!next.TWILIO_WEBHOOK_BASE_URL && next.API_PUBLIC_URL) {
      next = { ...next, TWILIO_WEBHOOK_BASE_URL: next.API_PUBLIC_URL };
    }
    if (!next.TELECOM_WEBHOOK_BASE_URL && next.TWILIO_WEBHOOK_BASE_URL) {
      next = { ...next, TELECOM_WEBHOOK_BASE_URL: next.TWILIO_WEBHOOK_BASE_URL };
    }
    // Alias OPEN_ROUTER_API_KEY → OPENROUTER_API_KEY (common env naming)
    if (!next.OPENROUTER_API_KEY && next.OPEN_ROUTER_API_KEY) {
      next = { ...next, OPENROUTER_API_KEY: next.OPEN_ROUTER_API_KEY };
    }
    // Treat CDK placeholders as unset; fall back to OPENAI_API_KEY when that holds the
    // real OpenRouter key (historically stored in SkoutDev/openai during the migration).
    const isPlaceholder = (v?: string) =>
      !v ||
      v.trim() === "" ||
      v.trim().toLowerCase() === "replace-me" ||
      v.trim().toLowerCase() === "changeme";
    if (isPlaceholder(next.OPENROUTER_API_KEY)) {
      const fallback = next.OPENAI_API_KEY;
      next = {
        ...next,
        OPENROUTER_API_KEY: isPlaceholder(fallback) ? undefined : fallback,
      };
    }

    const authModeResolved = applyAuthModeEnv({
      authModeRaw: next.AUTH_MODE,
      nodeEnv: next.NODE_ENV,
      authStub: next.AUTH_STUB,
      clerkSecretKey: next.CLERK_SECRET_KEY,
      authJwtPrivateKey: next.AUTH_JWT_PRIVATE_KEY,
      authJwtKid: next.AUTH_JWT_KID,
      authJwtPublicKeySet: next.AUTH_JWT_PUBLIC_KEY_SET,
      appRole: "api",
    });
    if (
      authModeResolved.AUTH_MODE_LEGACY_DERIVED &&
      next.NODE_ENV !== "test" &&
      !process.env.VITEST
    ) {
      console.warn(AUTH_MODE_DEPRECATION_WARNING);
    }
    return { ...next, ...authModeResolved };
  });

export type Env = z.infer<typeof envSchema>;

export function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error("Invalid environment:", parsed.error.flatten().fieldErrors);
    throw new Error("Invalid environment configuration");
  }
  return parsed.data;
}