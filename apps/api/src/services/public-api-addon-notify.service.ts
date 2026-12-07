import { and, eq, inArray } from "drizzle-orm";
import { schema, type Db } from "@skout/db";
import { createLogger } from "@skout/observability";
import {
  ctaButton,
  escapeHtml,
  renderTransactionalLayout,
  type MailOptions,
} from "./mail.service.js";
import type { AddonRequestView } from "./public-api-addon.service.js";

const log = createLogger("public-api-addon-notify");
const { workspaceMembers, users, workspaces } = schema;

/** Every workspace Admin's email address. */
export async function workspaceAdminEmails(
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
        // Owners approve too (canApproveAddon), so they are told as well.
        inArray(workspaceMembers.role, ["owner", "admin"]),
      ),
    );
  return [
    ...new Set(rows.map((r) => r.email.trim().toLowerCase()).filter(Boolean)),
  ];
}

const developersLink = (appUrl: string | undefined) =>
  appUrl ? `${appUrl.replace(/\/$/, "")}/settings/developers` : null;

function mail(
  to: string,
  title: string,
  lines: string[],
  link: string | null,
  linkLabel: string,
  footerNote: string,
): MailOptions {
  const bodyHtml = `
    ${lines.map((l) => `<p style="margin:0 0 16px;">${escapeHtml(l)}</p>`).join("")}
    ${link ? `<p style="margin:0 0 8px;">${ctaButton(link, linkLabel)}</p>` : ""}
  `;
  return {
    to,
    subject: title,
    text: [
      ...lines.flatMap((l) => [l, ""]),
      ...(link ? [`${linkLabel}: ${link}`] : []),
    ]
      .join("\n")
      .trim(),
    html: renderTransactionalLayout({
      preheader: title,
      title,
      bodyHtml,
      footerNote,
    }),
  };
}

export function buildAddonRequestedEmail(
  to: string,
  workspaceName: string,
  requesterEmail: string | null,
  note: string | null,
  appUrl: string | undefined,
): MailOptions {
  const who = requesterEmail ?? "A member";
  return mail(
    to,
    `${who} asked to enable the Skout API in ${workspaceName}`,
    [
      `${who} asked to enable the Skout API add-on for ${workspaceName}.`,
      ...(note ? [`Their note: "${note}"`] : []),
      "As a workspace admin, review the request and the API terms. If you approve, Skout's team does a final check before the API is switched on.",
    ],
    developersLink(appUrl),
    "Review the request",
    "You're getting this because you're an admin of this Skout AI workspace.",
  );
}

export function buildAddonDecisionEmail(
  to: string,
  workspaceName: string,
  outcome: "approved" | "rejected",
  note: string | null,
  appUrl: string | undefined,
): MailOptions {
  return outcome === "approved"
    ? mail(
        to,
        `The Skout API is enabled for ${workspaceName}`,
        [
          `Your request was approved and the Skout API add-on is now enabled for ${workspaceName}.`,
          "Workspace owners and admins can create API keys in Settings → Developers.",
        ],
        developersLink(appUrl),
        "Open Developers settings",
        "You're getting this because you asked for the Skout API add-on.",
      )
    : mail(
        to,
        `Your Skout API request for ${workspaceName} was not approved`,
        [
          `Your request to enable the Skout API add-on for ${workspaceName} was not approved.`,
          ...(note ? [`Reason: ${note}`] : []),
        ],
        developersLink(appUrl),
        "Open Developers settings",
        "You're getting this because you asked for the Skout API add-on.",
      );
}

async function workspaceName(db: Db, workspaceId: string): Promise<string> {
  const [ws] = await db
    .select({ name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return ws?.name ?? "your workspace";
}

/** A request waits for a workspace Admin: email every Admin. Never fails the request. */
export async function notifyAdminsOfAddonRequest(
  db: Db,
  send: (m: MailOptions) => Promise<unknown>,
  r: AddonRequestView,
  appUrl: string | undefined,
): Promise<number> {
  try {
    const name = await workspaceName(db, r.workspace_id);
    const admins = await workspaceAdminEmails(db, r.workspace_id);
    for (const to of admins)
      await send(
        buildAddonRequestedEmail(
          to,
          name,
          r.requested_by_email,
          r.request_note,
          appUrl,
        ),
      );
    return admins.length;
  } catch (err) {
    log.error("could not email admins about an API add-on request", err, {
      workspaceId: r.workspace_id,
    });
    return 0;
  }
}

/** A request was approved by ops or rejected: tell whoever asked. Never fails the decision. */
export async function notifyRequesterOfAddonDecision(
  db: Db,
  send: (m: MailOptions) => Promise<unknown>,
  r: AddonRequestView,
  appUrl: string | undefined,
): Promise<boolean> {
  if (
    !r.requested_by_email ||
    (r.status !== "approved" && r.status !== "rejected")
  )
    return false;
  try {
    await send(
      buildAddonDecisionEmail(
        r.requested_by_email,
        await workspaceName(db, r.workspace_id),
        r.status,
        r.decision_note,
        appUrl,
      ),
    );
    return true;
  } catch (err) {
    log.error(
      "could not email the requester about an API add-on decision",
      err,
      { workspaceId: r.workspace_id },
    );
    return false;
  }
}
