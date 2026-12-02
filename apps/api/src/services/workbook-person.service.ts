/**
 * Section 7.1 / Section 5 DOCUMENTED READ-MODEL EXCEPTION (Enterprise Completion Plan) - see
 * docs/adr/0003-read-model-exceptions.md.
 *   - Tables touched directly: contacts (owned by apps/crm), read only.
 *   - Owning service: apps/api
 *   - Reason: WB2-062/063 find the Skout prospect already behind an email address before making one.
 *   - Review date: 2026-12-01
 */
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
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

/** For each address, the ids of this workspace's prospects that have it, oldest first. */
export async function prospectsWithEmails(db: Db, workspaceId: string, emails: string[]): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  if (!emails.length) return found;
  const wanted = sql`(SELECT x FROM jsonb_array_elements_text(${JSON.stringify(emails)}::text::jsonb) AS x)`;
  const activated = await db
    .select({ id: prospectActivations.prospectId, email: sql<string>`lower(${prospectActivations.snapshot} ->> 'email')` })
    .from(prospectActivations)
    .where(scopedTo(prospectActivations, workspaceId, sql`lower(${prospectActivations.snapshot} ->> 'email') IN ${wanted}`))
    .orderBy(asc(prospectActivations.activatedAt), asc(prospectActivations.prospectId));
  const linked = await db
    .select({ id: contacts.sourceProspectId, email: sql<string>`lower(${contacts.email})` })
    .from(contacts)
    .where(scopedTo(contacts, workspaceId, and(sql`lower(${contacts.email}) IN ${wanted}`, isNotNull(contacts.sourceProspectId), isNull(contacts.deletedAt))))
    .orderBy(asc(contacts.createdAt), asc(contacts.id));
  for (const { id, email } of [...activated, ...linked]) {
    const ids = found.get(email) ?? found.set(email, []).get(email)!;
    if (!ids.includes(id!) && ids.length < 40) ids.push(id!);
  }
  return found;
}

/** What resolving a person needs to know about the workspace's prospects. */
export interface PersonLookup {
  /** The address outreach to this prospect would go to; null when Skout holds no such prospect. */
  resolved(prospectId: string): Promise<{ email: string | null } | null>;
  activated(prospectId: string): Promise<boolean>;
  withEmail(email: string): Promise<string[]>;
}

/** Asks the database for each thing as it is needed: for acting on one row, as things are now. */
export function directLookup(db: Db, config: Env, workspaceId: string): PersonLookup {
  return {
    async resolved(prospectId) {
      const found = await resolveProspectFields(config, db, workspaceId, prospectId);
      return found ? { email: found.email?.trim().toLowerCase() ?? null } : null;
    },
    async activated(prospectId) {
      const [found] = await db.select({ id: prospectActivations.prospectId }).from(prospectActivations).where(scopedTo(prospectActivations, workspaceId, eq(prospectActivations.prospectId, prospectId))).limit(1);
      return Boolean(found);
    },
    withEmail: async (email) => (await prospectsWithEmails(db, workspaceId, [email])).get(email) ?? [],
  };
}

/**
 * The same answers for many people at once, for counting a preview: addresses and stored prospects are read in a few
 * queries. Only prospects that exist are then resolved one by one.
 */
export async function batchedLookup(db: Db, config: Env, workspaceId: string, people: PersonIdentity[]): Promise<PersonLookup> {
  const emails = [...new Set(people.flatMap((p) => normalizedEmail(p.email) ?? []))];
  const byEmail = await prospectsWithEmails(db, workspaceId, emails);
  const derived = [...new Set(people.flatMap((p) => derivedIds(p)))];
  const stored = new Set<string>();
  if (derived.length) {
    const found = await db.select({ id: prospectActivations.prospectId }).from(prospectActivations).where(scopedTo(prospectActivations, workspaceId, inArray(prospectActivations.prospectId, derived)));
    for (const row of found) stored.add(row.id);
  }
  const direct = directLookup(db, config, workspaceId);
  const resolved = new Map<string, ReturnType<PersonLookup["resolved"]>>();
  return {
    resolved: (id) => resolved.get(id) ?? resolved.set(id, direct.resolved(id)).get(id)!,
    activated: async (id) => stored.has(id),
    withEmail: async (email) => byEmail.get(email) ?? [],
  };
}

/** The ids a new prospect for this person could have. */
function derivedIds(identity: PersonIdentity): string[] {
  const email = normalizedEmail(identity.email);
  const profile = identity.linkedinUrl ? linkedinKey(identity.linkedinUrl) : null;
  return [...(profile ? [prospectIdForCanonicalKey(profile)] : []), ...(email ? [prospectIdForCanonicalKey(`email:${email}`)] : [])];
}

/**
 * The prospect for a person, or null when the row doesn't identify one. With `emailMustBe`, only a prospect whose
 * outreach would go to that address will do, which is what enrolling it in a sequence sends to.
 */
export async function resolvePerson(lookup: PersonLookup, identity: PersonIdentity, emailMustBe?: string): Promise<ResolvedPerson | null> {
  const email = normalizedEmail(identity.email);
  const profile = identity.linkedinUrl ? linkedinKey(identity.linkedinUrl) : null;
  const fits = async (prospectId: string) => !emailMustBe || (await lookup.resolved(prospectId))?.email === emailMustBe;

  const candidates: string[] = [];
  if (identity.prospectId && (await lookup.resolved(identity.prospectId))) candidates.push(identity.prospectId);
  const fromProfile = profile ? prospectIdForCanonicalKey(profile) : null;
  if (fromProfile && (await lookup.activated(fromProfile))) candidates.push(fromProfile);
  if (email) candidates.push(...(await lookup.withEmail(email)));
  for (const prospectId of new Set(candidates)) if (await fits(prospectId)) return { prospectId };

  const key = email ? `email:${email}` : null;
  // A profile names a person for certain; an address does when there is no profile, or when it is the one wanted.
  const prospectId = fromProfile && !emailMustBe ? fromProfile : key ? prospectIdForCanonicalKey(key) : fromProfile;
  if (!prospectId) return null;
  if (await lookup.activated(prospectId)) return (await fits(prospectId)) ? { prospectId } : null;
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
