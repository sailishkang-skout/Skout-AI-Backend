/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: contacts (owned by apps/crm), read only.
 *   - Owning service: apps/api
 *   - Reason: WB2-062/063 find the Skout prospect already behind an email address before making one.
 *   - Review date: 2026-12-01
 */
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { schema, scopedTo, type Db } from "@skout/db";
import type { Env } from "../config/env.js";
import { isEmailAddress } from "./cops-can-contact.js";
import { canonicalPublicProfileUrl, prospectIdForCanonicalKey } from "./enrichment/capture-identity.js";
import { resolveProspectFields } from "./prospect-resolver.service.js";
import { linkedinKey } from "./workbook-suppression.service.js";

/**
 * Which Skout prospect a workbook row's person is (WB2-062, WB2-063). An existing prospect is always preferred: the
 * one the row is linked to, then one with the same LinkedIn profile, then one with the same email address. A new one
 * gets an id worked out from that profile or address, so asking twice, or two rows holding the same person, can never
 * make two. A name alone identifies nobody.
 */
const { prospectActivations, contacts } = schema;

export interface PersonIdentity {
  /** The prospect the workbook row is already linked to. */
  prospectId?: string | null;
  email?: string;
  linkedinUrl?: string;
  fullName?: string;
  companyName?: string;
  companyDomain?: string;
  title?: string;
}

export interface ResolvedPerson {
  prospectId: string;
  /** What to store for it, when Skout holds no such prospect yet. */
  create?: Record<string, unknown>;
}

export const normalizedEmail = (value: string | undefined): string | undefined => {
  const email = value?.trim().toLowerCase();
  return email && isEmailAddress(email) ? email : undefined;
};

/** Ids of this workspace's prospects with an email address, oldest first. */
export async function prospectsWithEmail(db: Db, workspaceId: string, email: string): Promise<string[]> {
  const activated = await db
    .select({ id: prospectActivations.prospectId })
    .from(prospectActivations)
    .where(scopedTo(prospectActivations, workspaceId, sql`lower(${prospectActivations.snapshot} ->> 'email') = ${email}`))
    .orderBy(asc(prospectActivations.activatedAt), asc(prospectActivations.prospectId))
    .limit(20);
  const linked = await db
    .select({ id: contacts.sourceProspectId })
    .from(contacts)
    .where(scopedTo(contacts, workspaceId, and(sql`lower(${contacts.email}) = ${email}`, isNotNull(contacts.sourceProspectId), isNull(contacts.deletedAt))))
    .orderBy(asc(contacts.createdAt), asc(contacts.id))
    .limit(20);
  return [...new Set([...activated.map((r) => r.id), ...linked.map((r) => r.id!)])];
}

async function activated(db: Db, workspaceId: string, prospectId: string): Promise<boolean> {
  const [found] = await db.select({ id: prospectActivations.prospectId }).from(prospectActivations).where(scopedTo(prospectActivations, workspaceId, eq(prospectActivations.prospectId, prospectId))).limit(1);
  return Boolean(found);
}

/**
 * The prospect for a person, or null when the row doesn't identify one. With `emailMustBe`, only a prospect whose
 * outreach would go to that address will do, which is what enrolling it in a sequence sends to.
 */
export async function resolvePerson(db: Db, config: Env, workspaceId: string, identity: PersonIdentity, emailMustBe?: string): Promise<ResolvedPerson | null> {
  const email = normalizedEmail(identity.email);
  const profile = identity.linkedinUrl ? linkedinKey(identity.linkedinUrl) : null;
  const fits = async (prospectId: string) => {
    if (!emailMustBe) return true;
    const resolved = await resolveProspectFields(config, db, workspaceId, prospectId);
    return resolved?.email?.trim().toLowerCase() === emailMustBe;
  };

  const candidates: string[] = [];
  if (identity.prospectId && (await resolveProspectFields(config, db, workspaceId, identity.prospectId))) candidates.push(identity.prospectId);
  const fromProfile = profile ? prospectIdForCanonicalKey(profile) : null;
  if (fromProfile && (await activated(db, workspaceId, fromProfile))) candidates.push(fromProfile);
  if (email) candidates.push(...(await prospectsWithEmail(db, workspaceId, email)));
  for (const prospectId of new Set(candidates)) if (await fits(prospectId)) return { prospectId };

  const key = email ? `email:${email}` : null;
  // A profile names a person for certain; an address does when there is no profile, or when it is the one wanted.
  const prospectId = fromProfile && !emailMustBe ? fromProfile : key ? prospectIdForCanonicalKey(key) : fromProfile;
  if (!prospectId) return null;
  if (await activated(db, workspaceId, prospectId)) return (await fits(prospectId)) ? { prospectId } : null;
  const create = Object.fromEntries(
    Object.entries({
      prospectId,
      email,
      linkedinUrl: profile ? canonicalPublicProfileUrl(profile.slice("in:".length)) : undefined,
      fullName: identity.fullName,
      companyName: identity.companyName,
      companyDomain: identity.companyDomain,
      title: identity.title,
    }).filter(([, value]) => value)
  );
  return { prospectId, create };
}

/** Stores a prospect found to be missing; one that appeared meanwhile is left as it is. */
export async function createProspect(db: Db, workspaceId: string, person: ResolvedPerson): Promise<void> {
  if (!person.create) return;
  await db.insert(prospectActivations).values({ workspaceId, prospectId: person.prospectId, companyId: person.prospectId, snapshot: person.create }).onConflictDoNothing();
}
