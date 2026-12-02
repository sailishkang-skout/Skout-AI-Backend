import { and, eq } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { createLogger } from "@skout/observability";
import {
  ctaButton,
  escapeHtml,
  renderTransactionalLayout,
  type MailOptions,
} from "./mail.service.js";

const log = createLogger("public-api-key-notify");
const { workspaceMembers, users, workspaces } = schema;

export interface NewLiveKeyNotice {
  workspaceId: string;
  keyName: string;
  maskedKey: string;
  scopes: string[];
  expiresAt: string;
  createdByEmail: string | null;
  /** "created" for a new key, "rotated" for a replacement issued by rotation. */
  reason: "created" | "rotated";
  appUrl: string | undefined;
}

/** Every Owner's email address in the workspace. */
export async function workspaceOwnerEmails(
  db: Db,
  workspaceId: string,
): Promise<string[]> {
  const rows = await db
    .select({ email: users.email })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.role, "owner"),
      ),
    );
  return [
    ...new Set(rows.map((r) => r.email.trim().toLowerCase()).filter(Boolean)),
  ];
}

export function buildNewLiveKeyEmail(
  to: string,
  workspaceName: string,
  n: NewLiveKeyNotice,
): MailOptions {
  const verb =
    n.reason === "rotated" ? "rotated, issuing a new live key" : "created";
  const title = `A live API key was ${n.reason === "rotated" ? "rotated" : "created"} in ${workspaceName}`;
  const who = n.createdByEmail ?? "a workspace admin";
  const expires = new Date(n.expiresAt).toUTCString().replace(/ GMT$/, " UTC");
  const link = n.appUrl
    ? `${n.appUrl.replace(/\/$/, "")}/settings/developers`
    : null;
  const bodyHtml = `
    <p style="margin:0 0 16px;">${escapeHtml(who)} ${escapeHtml(verb)} in <strong>${escapeHtml(workspaceName)}</strong>.</p>
    <p style="margin:0 0 4px;">Key: <strong>${escapeHtml(n.keyName)}</strong> (<code>${escapeHtml(n.maskedKey)}</code>)</p>
    <p style="margin:0 0 4px;">Scopes: ${escapeHtml(n.scopes.join(", "))}</p>
    <p style="margin:0 0 16px;">Expires: ${escapeHtml(expires)}</p>
    <p style="margin:0 0 16px;">Live keys spend the workspace's Data Credits. If you don't recognise this, revoke the key now.</p>
    ${link ? `<p style="margin:0 0 8px;">${ctaButton(link, "Review API keys")}</p>` : ""}
  `;
  return {
    to,
    subject: title,
    text: [
      `${who} ${verb} in ${workspaceName}.`,
      "",
      `Key: ${n.keyName} (${n.maskedKey})`,
      `Scopes: ${n.scopes.join(", ")}`,
      `Expires: ${expires}`,
      "",
      "Live keys spend the workspace's Data Credits. If you don't recognise this, revoke the key now.",
      ...(link ? ["", `Review API keys: ${link}`] : []),
    ].join("\n"),
    html: renderTransactionalLayout({
      preheader: title,
      title,
      bodyHtml,
      footerNote:
        "You're getting this because you own this Skout AI workspace. Every owner is told about every new live API key.",
    }),
  };
}

/**
 * D7 / KEY-2: every Owner is emailed about every new live key. Sending never fails the key change
 * (the key exists either way); a failure is logged.
 */
export async function notifyOwnersOfNewLiveKey(
  db: Db,
  send: (m: MailOptions) => Promise<unknown>,
  n: NewLiveKeyNotice,
): Promise<number> {
  try {
    const [ws] = await db
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, n.workspaceId))
      .limit(1);
    const owners = await workspaceOwnerEmails(db, n.workspaceId);
    for (const to of owners)
      await send(buildNewLiveKeyEmail(to, ws?.name ?? "your workspace", n));
    return owners.length;
  } catch (err) {
    log.error("could not email owners about a new live API key", err, {
      workspaceId: n.workspaceId,
    });
    return 0;
  }
}

export interface OpsKeyActionNotice {
  workspaceId: string;
  workspaceName: string;
  keyName: string;
  maskedKey: string;
  action: "suspend" | "unsuspend" | "revoke";
  reason: string;
  appUrl: string | undefined;
}

export function buildOpsKeyActionEmail(
  to: string,
  n: OpsKeyActionNotice,
): MailOptions {
  const title = {
    suspend: `Skout suspended an API key in ${n.workspaceName}`,
    unsuspend: `An API key in ${n.workspaceName} works again`,
    revoke: `Skout revoked an API key in ${n.workspaceName}`,
  }[n.action];
  const effect = {
    suspend:
      "Requests with this key are refused until the suspension is lifted. Contact Skout support to resolve it.",
    unsuspend:
      "Skout lifted the suspension, so requests with this key work again.",
    revoke:
      "Requests with this key are refused permanently. Create a new key in Settings → Developers if you still need access.",
  }[n.action];
  const link = n.appUrl
    ? `${n.appUrl.replace(/\/$/, "")}/settings/developers`
    : null;
  const lines = [
    `Key: ${n.keyName} (${n.maskedKey})`,
    `Reason: ${n.reason}`,
    effect,
  ];
  const bodyHtml = `
    <p style="margin:0 0 4px;">Key: <strong>${escapeHtml(n.keyName)}</strong> (<code>${escapeHtml(n.maskedKey)}</code>)</p>
    <p style="margin:0 0 16px;">Reason: ${escapeHtml(n.reason)}</p>
    <p style="margin:0 0 16px;">${escapeHtml(effect)}</p>
    ${link ? `<p style="margin:0 0 8px;">${ctaButton(link, "Review API keys")}</p>` : ""}
  `;
  return {
    to,
    subject: title,
    text: [...lines, ...(link ? ["", `Review API keys: ${link}`] : [])].join(
      "\n",
    ),
    html: renderTransactionalLayout({
      preheader: title,
      title,
      bodyHtml,
      footerNote:
        "You're getting this because you own this Skout AI workspace.",
    }),
  };
}

/** OPS-3: every Owner is emailed when Skout suspends, restores or revokes one of their keys. Never fails the action. */
export async function notifyOwnersOfOpsKeyAction(
  db: Db,
  send: (m: MailOptions) => Promise<unknown>,
  n: OpsKeyActionNotice,
): Promise<number> {
  try {
    const owners = await workspaceOwnerEmails(db, n.workspaceId);
    for (const to of owners) await send(buildOpsKeyActionEmail(to, n));
    return owners.length;
  } catch (err) {
    log.error("could not email owners about a CustomerOps key action", err, {
      workspaceId: n.workspaceId,
    });
    return 0;
  }
}

export interface LeakedKeyNotice {
  workspaceId: string;
  keyName: string;
  maskedKey: string;
  /** Public page where GitHub found the key. Shown only when it is an https URL. */
  foundAt: string | undefined;
  appUrl: string | undefined;
}

export function buildLeakedKeyEmail(
  to: string,
  workspaceName: string,
  n: LeakedKeyNotice,
): MailOptions {
  const title = `A leaked API key was revoked in ${workspaceName}`;
  const foundAt = n.foundAt?.startsWith("https://") ? n.foundAt : null;
  const link = n.appUrl
    ? `${n.appUrl.replace(/\/$/, "")}/settings/developers`
    : null;
  const lines = [
    "GitHub found this API key in public, so Skout revoked it. Requests with it are now refused.",
    `Key: ${n.keyName} (${n.maskedKey})`,
    ...(foundAt ? [`Found at: ${foundAt}`] : []),
    "Create a new key, update your systems, and check the key's recent usage for calls you don't recognise.",
  ];
  const bodyHtml = `
    ${lines.map((l) => `<p style="margin:0 0 12px;">${escapeHtml(l)}</p>`).join("")}
    ${link ? `<p style="margin:0 0 8px;">${ctaButton(link, "Review API keys")}</p>` : ""}
  `;
  return {
    to,
    subject: title,
    text: [...lines, ...(link ? ["", `Review API keys: ${link}`] : [])].join(
      "\n",
    ),
    html: renderTransactionalLayout({
      preheader: title,
      title,
      bodyHtml,
      footerNote:
        "You're getting this because you own this Skout AI workspace.",
    }),
  };
}

/** KEY-13: every Owner is emailed when a leaked key is revoked. Never fails the revocation. */
export async function notifyOwnersOfLeakedKey(
  db: Db,
  send: (m: MailOptions) => Promise<unknown>,
  n: LeakedKeyNotice,
): Promise<number> {
  try {
    const [ws] = await db
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, n.workspaceId))
      .limit(1);
    const owners = await workspaceOwnerEmails(db, n.workspaceId);
    for (const to of owners)
      await send(buildLeakedKeyEmail(to, ws?.name ?? "your workspace", n));
    return owners.length;
  } catch (err) {
    log.error("could not email owners about a leaked API key", err, {
      workspaceId: n.workspaceId,
    });
    return 0;
  }
}
