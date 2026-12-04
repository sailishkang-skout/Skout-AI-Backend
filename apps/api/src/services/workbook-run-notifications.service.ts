import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { schema, scopedTo, type Db } from "@skout/db";
import { createLogger } from "@skout/observability";
import type { Env } from "../config/env.js";
import { productAppUrl } from "../utils/app-url.js";
import { ctaButton, escapeHtml, renderTransactionalLayout, sendMail } from "./mail.service.js";

/**
 * Telling the person who started a run that it ended (WB2-056; Workbooks PRD RUN-9): always in the app, and by email
 * too when the run took more than ten minutes. Email is on unless the person turns it off in Settings → Notifications
 * (product decision, 4 December 2026), so having no stored preference means on. Both are worked out from the run
 * as stored, and what has been sent is stored with it, so retries, redelivered jobs and restarts send nothing twice.
 *
 * An email is claimed before it is sent. If the process dies mid-send it is not tried again: a missing email is
 * better than a second one, and the notification in the app is already there.
 */
const { workbooks, workbookColumns, workbookRuns, workspaceMembers, users, notifications, notificationPreferences } = schema;
const log = createLogger("workbook-run-notifications");

export const NOTIFICATION_TYPE = "workbook.run.finished";
export const EMAIL_AFTER_MS = 10 * 60_000;
export const EMAIL_ATTEMPTS = 3;
const ENDED = ["completed", "cancelled", "failed"];
/** The sweeper stops trying for runs that ended longer ago than this. */
const OWED_FOR = "1 day";

const TITLES: Record<string, string> = { completed: "Run finished", cancelled: "Run cancelled", failed: "Run failed" };

export async function notifyRunFinished(db: Db, config: Env, workspaceId: string, runId: string): Promise<void> {
  const run = await announce(db, workspaceId, runId);
  if (!run) return;

  const [claimed] = await db
    .update(workbookRuns)
    .set({ emailState: "sending", emailAttempts: sql`email_attempts + 1` })
    .where(and(eq(workbookRuns.id, runId), inArray(workbookRuns.emailState, ["pending", "retry"])))
    .returning({ attempts: workbookRuns.emailAttempts });
  if (!claimed) return;
  const settle = (emailState: string) => db.update(workbookRuns).set({ emailState }).where(eq(workbookRuns.id, runId));
  try {
    const to = await emailRecipient(db, workspaceId, run.userId);
    if (!to) return void (await settle("not_needed"));
    const app = productAppUrl(config.FRONTEND_URL ?? config.CORS_ORIGIN?.[0] ?? "http://localhost:3000");
    const link = `${app}/enrichment/workbooks-v2?workbook=${run.workbookId}&run=${runId}`;
    const settings = `${app}/settings/notifications`;
    const { sent } = await sendMail(config, {
      to,
      subject: `${run.title}: ${run.subject}`,
      text: `${run.subject}\n\n${run.summary}\n\nOpen the run: ${link}\n\nTurn these emails off: ${settings}`,
      html: renderTransactionalLayout({
        preheader: run.summary,
        title: run.title,
        bodyHtml: `<p><strong>${escapeHtml(run.subject)}</strong></p><p>${escapeHtml(run.summary)}</p><p>${ctaButton(link, "Open the run")}</p><p><a href="${escapeHtml(settings)}">Turn these emails off</a></p>`,
        footerNote: "You're receiving this because a workbook run you started took more than 10 minutes.",
      }),
    });
    await settle(sent ? "sent" : "unavailable");
  } catch (error) {
    // The sending failed, so it is free to be claimed again, a few times.
    await settle(claimed.attempts >= EMAIL_ATTEMPTS ? "failed" : "retry");
    log.warn("could not email about a run", { runId, error: error instanceof Error ? error.name : "unknown" });
  }
}

interface Announcement {
  userId: string;
  workbookId: string;
  title: string;
  subject: string;
  summary: string;
}

/**
 * Writes the in-app notification, once, and says what an email would carry if one is still owed; null if the run
 * hasn't ended, isn't this workspace's, or has nobody left to tell.
 */
async function announce(db: Db, workspaceId: string, runId: string): Promise<Announcement | null> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const [run] = await tx
      .select()
      .from(workbookRuns)
      .where(and(eq(workbookRuns.id, runId), inArray(workbookRuns.status, ENDED)))
      .for("update");
    if (!run?.finishedAt) return null;
    const [book] = await tx
      .select({ name: workbooks.name })
      .from(workbooks)
      .where(and(eq(workbooks.id, run.workbookId), eq(workbooks.workspaceId, workspaceId), isNull(workbooks.deletedAt)));
    if (!book) return null;
    if (run.notifiedAt && run.emailState !== "pending" && run.emailState !== "retry") return null;
    const [member] = run.startedBy
      ? await tx.select({ id: workspaceMembers.userId }).from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, run.startedBy))).limit(1)
      : [];
    const [column] = await tx.select({ name: workbookColumns.name }).from(workbookColumns).where(and(eq(workbookColumns.workbookId, run.workbookId), eq(workbookColumns.id, run.columnId)));

    const count = (key: string) => run.counts[key] ?? 0;
    const cancelled = count("cancelled");
    const message: Announcement | null = member
      ? {
          userId: member.id,
          workbookId: run.workbookId,
          title: TITLES[run.status]!,
          subject: `${book.name} · ${column?.name ?? "column"}`,
          summary: `Found ${count("found")}, not found ${count("not_found")}, skipped ${count("skipped")}, errors ${count("error")}${cancelled ? `, not run ${cancelled}` : ""}. Credits used: ${run.creditsUsed}.`,
        }
      : null;
    if (!run.notifiedAt) {
      const long = run.finishedAt.getTime() - (run.startedAt ?? run.finishedAt).getTime() > EMAIL_AFTER_MS;
      if (message) {
        await tx
          .insert(notifications)
          .values({
            workspaceId,
            userId: message.userId,
            type: NOTIFICATION_TYPE,
            title: `${message.title}: ${message.subject}`,
            body: message.summary,
            entityType: "workbook_run",
            entityId: `${run.workbookId}:${run.id}`,
            deliveredChannels: ["in_app"],
            sourceEventId: run.id,
          })
          .onConflictDoNothing();
      }
      const emailState = message && long ? "pending" : "not_needed";
      await tx.update(workbookRuns).set({ notifiedAt: new Date(), emailState }).where(eq(workbookRuns.id, run.id));
      if (emailState === "not_needed") return null;
    }
    return message;
  });
}

/** The address to write to, or null where the person chose notifications without email. */
async function emailRecipient(db: Db, workspaceId: string, userId: string): Promise<string | null> {
  const chosen = await db
    .select({ type: notificationPreferences.type, channel: notificationPreferences.channel })
    .from(notificationPreferences)
    .where(scopedTo(notificationPreferences, workspaceId, eq(notificationPreferences.userId, userId), inArray(notificationPreferences.type, [NOTIFICATION_TYPE, "*"])));
  const preference = chosen.find((c) => c.type === NOTIFICATION_TYPE) ?? chosen[0];
  if (preference && preference.channel !== "email" && preference.channel !== "both") return null;
  const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
  return user?.email ?? null;
}

/** Runs that ended but whose notification or email is still owed, such as after a crash or a mail outage. */
export async function notifyUnannouncedRuns(db: Db, config: Env, limit = 100): Promise<void> {
  const owed = await db
    .select({ runId: workbookRuns.id, workspaceId: workbooks.workspaceId })
    .from(workbookRuns)
    .innerJoin(workbooks, eq(workbooks.id, workbookRuns.workbookId))
    .where(
      and(
        inArray(workbookRuns.status, ENDED),
        isNull(workbooks.deletedAt),
        sql`${workbookRuns.finishedAt} >= now() - ${OWED_FOR}::interval`,
        or(isNull(workbookRuns.notifiedAt), inArray(workbookRuns.emailState, ["pending", "retry"]))
      )
    )
    .limit(limit);
  for (const run of owed) {
    await notifyRunFinished(db, config, run.workspaceId, run.runId).catch((error) =>
      log.warn("could not tell anyone a run ended", { runId: run.runId, error: error instanceof Error ? error.name : "unknown" })
    );
  }
}
