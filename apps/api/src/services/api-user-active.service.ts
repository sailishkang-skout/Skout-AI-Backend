import { and, eq, isNotNull } from "drizzle-orm";
import { schema, type Db } from "@skout/db";

const { users, authIdentities } = schema;

/**
 * ADD-3: may this user create live API keys? Yes when their email is verified and they aren't blocked.
 *
 * Verification is recorded on the sign-in identity (`auth_identities.email_verified_at`: email link, code,
 * Google, Microsoft, SSO). `users.is_active` was only backfilled for users who existed before the public API,
 * and nothing sets it since, so on its own it refused every newer user (found in the live test, 2026-12-08).
 * It still counts, for those backfilled users.
 */
export async function isActiveApiUser(db: Db, userId: string): Promise<boolean> {
  const [user] = await db
    .select({ isActive: users.isActive, isBlocked: users.isBlocked })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user || user.isBlocked) return false;
  if (user.isActive) return true;
  const [verified] = await db
    .select({ id: authIdentities.id })
    .from(authIdentities)
    .where(and(eq(authIdentities.userId, userId), isNotNull(authIdentities.emailVerifiedAt)))
    .limit(1);
  return Boolean(verified);
}
