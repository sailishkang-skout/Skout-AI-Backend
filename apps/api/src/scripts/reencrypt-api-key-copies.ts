import { and, eq, isNotNull, not, like } from "drizzle-orm";
import { createDb, schema, type Db } from "@skout/db";
import {
  decryptApiKeyCopy,
  encryptApiKeyCopy,
  keyEncryptionProblem,
  keyEncryptionRing,
  storedCopyVersion,
  type KeyEncryptionRing,
} from "../public-api/key-encryption.js";

/**
 * Runbook 7 (rotate API_KEY_ENCRYPTION_KEY): re-encrypts every stored API key copy that isn't on the current
 * key version. Run it once every API instance has the new key and the old one as API_KEY_ENCRYPTION_KEY_PREVIOUS.
 *
 *   node dist/scripts/reencrypt-api-key-copies.js            # prints what it would do
 *   node dist/scripts/reencrypt-api-key-copies.js --apply    # re-encrypts
 *
 * Prints counts and key ids only, never a key.
 */
export interface ReencryptResult {
  /** Copies on another version than the current one. */
  stale: number;
  reencrypted: number;
  /** Copies neither key opens (damaged, or a version no longer in the ring): those keys can't sign; rotate them. */
  unreadable: string[];
}

export async function reencryptApiKeyCopies(db: Db, ring: KeyEncryptionRing, apply: boolean): Promise<ReencryptResult> {
  const current = `k${ring.current.version}:%`;
  const rows = await db
    .select({ id: schema.apiKeys.id, prefix: schema.apiKeys.prefix, type: schema.apiKeys.type, copy: schema.apiKeys.signingKeyEnc })
    .from(schema.apiKeys)
    .where(and(isNotNull(schema.apiKeys.signingKeyEnc), not(like(schema.apiKeys.signingKeyEnc, current))));
  const result: ReencryptResult = { stale: rows.length, reencrypted: 0, unreadable: [] };
  for (const row of rows) {
    const key = decryptApiKeyCopy(row.copy, ring);
    if (!key) {
      result.unreadable.push(`sk_${row.type}_${row.prefix} (k${storedCopyVersion(row.copy) ?? "?"})`);
      continue;
    }
    if (!apply) continue;
    // Only if the row still holds the copy read above, so a concurrent rotation of the key isn't overwritten.
    const updated = await db
      .update(schema.apiKeys)
      .set({ signingKeyEnc: encryptApiKeyCopy(key, ring) })
      .where(and(eq(schema.apiKeys.id, row.id), eq(schema.apiKeys.signingKeyEnc, row.copy!)))
      .returning({ id: schema.apiKeys.id });
    result.reencrypted += updated.length;
  }
  return result;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const problem = keyEncryptionProblem(process.env);
  if (problem) throw new Error(problem);
  const ring = keyEncryptionRing(process.env)!;
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is missing");
  const { db, sql } = createDb(process.env.DATABASE_URL);
  try {
    const r = await reencryptApiKeyCopies(db, ring, apply);
    console.log(
      `current version k${ring.current.version}; previous ${ring.previous ? `k${ring.previous.version}` : "not set"}; ` +
        `${r.stale} copies on another version; ${apply ? `${r.reencrypted} re-encrypted` : "dry run, nothing changed (add --apply)"}`
    );
    if (r.unreadable.length > 0) {
      console.log(`${r.unreadable.length} copies can't be opened with either key; those keys can't sign until rotated:`);
      for (const id of r.unreadable) console.log(`  ${id}`);
    }
  } finally {
    await sql.end();
  }
}

if (process.argv[1] && /reencrypt-api-key-copies\.(t|j)s$/.test(process.argv[1])) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
