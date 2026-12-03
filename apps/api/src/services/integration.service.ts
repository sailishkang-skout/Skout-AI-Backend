import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "@skout/db";
import { schema, scopedTo } from "@skout/db";
import { createLogger } from "@skout/observability";
import type { Env } from "../config/env.js";
import { HttpError } from "../utils/http.js";
import { UNTESTABLE_DATA_PROVIDERS, decryptSecretWithFallback, encryptSecret, maskApiKey } from "@skout/shared";
import { recordPrivilegedAction } from "@skout/auth";
import { probeProviderKey } from "./provider-key-probe.js";
import { getIntegrationEncryptionSecret } from "../utils/encryption-secrets.js";
import {
  DEFAULT_UNIPILE_DSN,
  INTEGRATION_PROVIDERS,
  getIntegrationMeta,
  isIntegrationProviderId,
  palConfigFromIntegrations,
  type IntegrationProviderId,
} from "./integration-providers.js";

const log = createLogger("integration.service");
const { workspaceIntegrations } = schema;

/**
 * Unipile's own dashboard displays the DSN without a scheme (e.g.
 * `api61.unipile.com:19183`), so users naturally paste it that way — but
 * `fetch()` requires an absolute URL. Without this, a schemeless DSN throws
 * on the ping request and surfaces as an opaque `provider_validation_failed`.
 */
export function normalizeUnipileDsn(dsn: string): string {
  const trimmed = dsn.trim().replace(/\/$/, "");
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export interface IntegrationDto {
  provider: IntegrationProviderId;
  name: string;
  description: string;
  docsUrl: string;
  category: "enrichment" | "messaging" | "gtm_import";
  connected: boolean;
  /** False when a key of this provider can't be tested: it is saved as `unverified`. */
  testable: boolean;
  keyHint: string | null;
  status: string | null;
  lastValidatedAt: string | null;
  creditDiscount: string;
  /** Optional Unipile DSN hint when connected */
  dsnHint?: string | null;
}

export class IntegrationService {
  constructor(
    private readonly db: Db | null,
    private readonly config: Env
  ) {}

  private get encryptionSecret(): string {
    return getIntegrationEncryptionSecret(this.config);
  }

  private get previousEncryptionSecret(): string | undefined {
    return this.config.INTEGRATION_ENCRYPTION_KEY_PREVIOUS;
  }

  private decryptStored(payload: string): string {
    return decryptSecretWithFallback(payload, this.encryptionSecret, this.previousEncryptionSecret);
  }

  async list(workspaceId: string): Promise<{ workspaceId: string; data: IntegrationDto[] }> {
    const rows = this.db
      ? await this.db
          .select()
          .from(workspaceIntegrations)
          .where(scopedTo(workspaceIntegrations, workspaceId))
      : [];

    const byProvider = new Map(rows.map((r) => [r.provider, r]));

    const data = INTEGRATION_PROVIDERS.map((meta) => {
      const row = byProvider.get(meta.id);
      let dsnHint: string | null = null;
      if (meta.id === "unipile" && row?.encryptedApiKey) {
        try {
          const parsed = JSON.parse(this.decryptStored(row.encryptedApiKey)) as {
            dsn?: string;
          };
          if (parsed?.dsn) dsnHint = parsed.dsn.replace(/^https?:\/\//, "").split("/")[0] ?? null;
        } catch {
          // legacy plain-key row
        }
      }
      return {
        provider: meta.id,
        name: meta.name,
        description: meta.description,
        docsUrl: meta.docsUrl,
        category: meta.category,
        connected: Boolean(row),
        testable: !UNTESTABLE_DATA_PROVIDERS.includes(meta.id),
        keyHint: row?.keyHint ?? null,
        status: row?.status ?? null,
        lastValidatedAt: row?.lastValidatedAt?.toISOString() ?? null,
        creditDiscount:
          meta.category === "messaging"
            ? "Powers LinkedIn & WhatsApp sends in sequences and Deliverability"
            : meta.id === "pipedrive"
              ? "Import into workbooks and push workbook rows once connected"
              : meta.category === "gtm_import"
              ? "Browse and import your Apollo sequences from Settings → Integrations once connected"
              : "25% off Skout credits when your key is used",
        dsnHint,
      };
    });

    return { workspaceId, data };
  }

  async save(
    workspaceId: string,
    provider: string,
    apiKey: string,
    extras?: { dsn?: string },
    /** Who is saving it, for the audit trail. */
    actorId?: string | null
  ): Promise<IntegrationDto> {
    if (!isIntegrationProviderId(provider)) {
      throw new HttpError("invalid_provider", 400);
    }
    const trimmed = apiKey.trim();
    if (trimmed.length < 8) {
      throw new HttpError("api_key_too_short", 400);
    }

    const dsn =
      provider === "unipile"
        ? normalizeUnipileDsn(extras?.dsn?.trim() || this.config.UNIPILE_DSN || DEFAULT_UNIPILE_DSN)
        : undefined;

    // A key nothing can test is saved as such, and never shown as checked.
    const testable = !UNTESTABLE_DATA_PROVIDERS.includes(provider);
    if (testable) await this.validateProviderKey(provider, trimmed, dsn);

    if (!this.db) {
      throw new HttpError("database_unavailable", 503);
    }

    const secretPayload =
      provider === "unipile" ? JSON.stringify({ apiKey: trimmed, dsn }) : trimmed;
    const encrypted = encryptSecret(secretPayload, this.encryptionSecret);
    const hint = maskApiKey(trimmed);
    const now = new Date();

    const status = testable ? "active" : "unverified";
    const lastValidatedAt = testable ? now : null;
    const [row] = await this.db
      .insert(workspaceIntegrations)
      .values({
        workspaceId,
        provider,
        encryptedApiKey: encrypted,
        keyHint: hint,
        status,
        lastValidatedAt,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [workspaceIntegrations.workspaceId, workspaceIntegrations.provider],
        set: {
          encryptedApiKey: encrypted,
          keyHint: hint,
          status,
          lastValidatedAt,
          updatedAt: now,
        },
      })
      .returning({ id: workspaceIntegrations.id });
    await this.audit(workspaceId, actorId, "integration.saved", row!.id, provider, { status });

    const listed = await this.list(workspaceId);
    const dto = listed.data.find((d) => d.provider === provider);
    if (!dto) throw new HttpError("integration_save_failed", 500);
    log.info("integration saved", { workspaceId, provider });
    return dto;
  }

  /** Who connected or removed which provider. Never anything about the key. */
  private async audit(workspaceId: string, actorId: string | null | undefined, action: string, integrationId: string, provider: string, after: Record<string, unknown>): Promise<void> {
    await recordPrivilegedAction(this.db!, {
      workspaceId,
      actorId: actorId && /^[0-9a-f-]{36}$/i.test(actorId) ? actorId : undefined,
      action,
      entityType: "workspace_integration",
      entityId: integrationId,
      afterState: { provider, ...after },
    });
  }

  async remove(workspaceId: string, provider: string, actorId?: string | null): Promise<void> {
    if (!isIntegrationProviderId(provider)) {
      throw new HttpError("invalid_provider", 400);
    }
    if (!this.db) throw new HttpError("database_unavailable", 503);
    const [removed] = await this.db
      .delete(workspaceIntegrations)
      .where(
        scopedTo(workspaceIntegrations, workspaceId, eq(workspaceIntegrations.provider, provider))
      )
      .returning({ id: workspaceIntegrations.id });
    if (removed) await this.audit(workspaceId, actorId, "integration.removed", removed.id, provider, {});
    log.info("integration removed", { workspaceId, provider });
  }

  async test(
    workspaceId: string,
    provider: string,
    apiKey?: string,
    extras?: { dsn?: string }
  ): Promise<{ ok: true }> {
    if (!isIntegrationProviderId(provider)) {
      throw new HttpError("invalid_provider", 400);
    }

    if (UNTESTABLE_DATA_PROVIDERS.includes(provider)) {
      throw new HttpError("key_test_unavailable", 422, { provider, message: `${getIntegrationMeta(provider).name} keys can't be tested from Skout. A wrong key shows up as failed lookups.` });
    }

    let key = apiKey?.trim();
    let dsn = extras?.dsn?.trim();
    if (!key) {
      if (provider === "unipile") {
        const creds = await this.loadWorkspaceUnipileCredentials(workspaceId);
        if (!creds) throw new HttpError("integration_not_configured", 404);
        key = creds.apiKey;
        dsn = dsn || creds.dsn;
      } else {
        const stored = await this.getDecryptedKey(workspaceId, provider);
        if (!stored) throw new HttpError("integration_not_configured", 404);
        key = stored;
      }
    }

    try {
      await this.validateProviderKey(
        provider,
        key,
        provider === "unipile"
          ? normalizeUnipileDsn(dsn || this.config.UNIPILE_DSN || DEFAULT_UNIPILE_DSN)
          : undefined
      );
    } catch (error) {
      // A stored key the provider now rejects is marked, so workbooks stop using it. An outage marks nothing.
      if (this.db && !apiKey && error instanceof HttpError && error.message === "invalid_api_key") {
        await this.db
          .update(workspaceIntegrations)
          .set({ status: "error", updatedAt: new Date() })
          .where(scopedTo(workspaceIntegrations, workspaceId, eq(workspaceIntegrations.provider, provider)));
      }
      throw error;
    }

    if (this.db && !apiKey) {
      await this.db
        .update(workspaceIntegrations)
        .set({ lastValidatedAt: new Date(), status: "active", updatedAt: new Date() })
        .where(
          scopedTo(workspaceIntegrations, workspaceId, eq(workspaceIntegrations.provider, provider))
        );
    }

    log.info("integration key validated", { workspaceId, provider });
    return { ok: true };
  }

  async loadWorkspacePalConfig(workspaceId: string) {
    if (!this.db) return {};
    const rows = await this.db
      .select()
      .from(workspaceIntegrations)
      .where(scopedTo(workspaceIntegrations, workspaceId));

    const keys: Partial<Record<IntegrationProviderId, string>> = {};
    for (const row of rows) {
      if (!isIntegrationProviderId(row.provider)) continue;
      if (row.provider === "unipile") continue;
      try {
        keys[row.provider] = this.decryptStored(row.encryptedApiKey);
      } catch {
        // Corrupt row — skip; user can re-save.
      }
    }
    return palConfigFromIntegrations(keys);
  }

  /** Workspace Unipile BYOK (falls back to null — caller uses platform env). */
  async loadWorkspaceUnipileCredentials(
    workspaceId: string
  ): Promise<{ apiKey: string; dsn: string } | null> {
    if (!this.db) return null;
    const [row] = await this.db
      .select()
      .from(workspaceIntegrations)
      .where(
        scopedTo(workspaceIntegrations, workspaceId, eq(workspaceIntegrations.provider, "unipile"))
      )
      .limit(1);
    if (!row) return null;
    try {
      const raw = this.decryptStored(row.encryptedApiKey);
      try {
        const parsed = JSON.parse(raw) as { apiKey?: string; dsn?: string };
        if (parsed?.apiKey?.trim()) {
          return {
            apiKey: parsed.apiKey.trim(),
            dsn: normalizeUnipileDsn(parsed.dsn || this.config.UNIPILE_DSN || DEFAULT_UNIPILE_DSN),
          };
        }
      } catch {
        // legacy plain API key
        if (raw.trim().length >= 8) {
          return {
            apiKey: raw.trim(),
            dsn: normalizeUnipileDsn(this.config.UNIPILE_DSN || DEFAULT_UNIPILE_DSN),
          };
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  /** Public wrapper for routes that need the raw decrypted key (e.g. R22.3 Apollo import). */
  async getDecryptedProviderKey(workspaceId: string, provider: IntegrationProviderId): Promise<string | null> {
    return this.getDecryptedKey(workspaceId, provider);
  }

  /**
   * A workspace's saved key with a mark of which saved key it is, which changes whenever one is saved again, so long
   * work can tell that the connection was replaced under it. The mark says nothing about the key itself. `apiKey` is
   * null when the stored key can no longer be read.
   */
  async getProviderConnection(workspaceId: string, provider: IntegrationProviderId): Promise<{ apiKey: string | null; status: string; revision: string } | null> {
    if (!this.db) return null;
    const [row] = await this.db
      .select()
      .from(workspaceIntegrations)
      .where(scopedTo(workspaceIntegrations, workspaceId, eq(workspaceIntegrations.provider, provider)))
      .limit(1);
    if (!row) return null;
    let apiKey: string | null = null;
    try {
      apiKey = this.decryptStored(row.encryptedApiKey);
    } catch {
      // Left null: the key has to be saved again.
    }
    return { apiKey, status: row.status, revision: createHash("sha256").update(row.encryptedApiKey).digest("hex").slice(0, 32) };
  }

  private async getDecryptedKey(
    workspaceId: string,
    provider: IntegrationProviderId
  ): Promise<string | null> {
    if (!this.db) return null;
    const [row] = await this.db
      .select()
      .from(workspaceIntegrations)
      .where(
        scopedTo(workspaceIntegrations, workspaceId, eq(workspaceIntegrations.provider, provider))
      )
      .limit(1);
    if (!row) return null;
    return this.decryptStored(row.encryptedApiKey);
  }

  /** Passes, or says why not in words the person can act on. Nothing from the provider's answer is passed on. */
  private async validateProviderKey(
    provider: IntegrationProviderId,
    apiKey: string,
    dsn?: string
  ): Promise<void> {
    const { name, docsUrl } = getIntegrationMeta(provider);
    const signal = AbortSignal.timeout(this.config.ENRICHMENT_REQUEST_TIMEOUT_MS);
    let verdict;
    try {
      verdict = await probeProviderKey(
        provider,
        apiKey,
        signal,
        provider === "unipile" ? normalizeUnipileDsn(dsn || this.config.UNIPILE_DSN || DEFAULT_UNIPILE_DSN) : undefined
      );
    } catch (err) {
      if (signal.aborted) {
        throw new HttpError("provider_timeout", 504, { provider, message: `${name} didn't answer in time. Try again shortly.` });
      }
      // The error itself is not logged or returned: a request URL in it may hold the key.
      log.warn("integration key test failed to reach the provider", { provider, error: err instanceof Error ? err.name : "unknown" });
      throw new HttpError("provider_validation_failed", 502, { provider, message: `${name} couldn't be reached to check the key. Try again shortly.` });
    }
    if (verdict === "invalid") {
      throw new HttpError("invalid_api_key", 400, { provider, message: `${name} rejected this key. Check it, and that it has API access: ${docsUrl}` });
    }
    if (verdict === "unavailable") {
      throw new HttpError("provider_validation_failed", 502, { provider, message: `${name} couldn't check the key just now. Try again shortly.` });
    }
  }
}

export function workspaceEngineCacheKey(
  platformCfg: unknown,
  workspaceCfg: unknown,
  phoneGate: number
): string {
  return createHash("sha256")
    .update(JSON.stringify({ platformCfg, workspaceCfg, phoneGate }))
    .digest("hex");
}

export function createIntegrationService(db: Db | null, config: Env): IntegrationService {
  return new IntegrationService(db, config);
}