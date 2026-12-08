import nodemailer from "nodemailer";
import { createLogger } from "@skout/observability";
import type { Env } from "../config/env.js";

const log = createLogger("mail.service");

export interface MailOptions {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Files sent with the email, such as a proposal PDF. */
  attachments?: { filename: string; content: Buffer; contentType: string }[];
}

export interface SendMailResult {
  /** True when SMTP accepted the message. False when SMTP is not configured. */
  sent: boolean;
  messageId?: string;
}

let _transport: ReturnType<typeof nodemailer.createTransport> | null = null;

function getTransport(config: Env): ReturnType<typeof nodemailer.createTransport> | null {
  if (!config.SMTP_HOST) return null;
  if (!_transport) {
    _transport = nodemailer.createTransport({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: config.SMTP_PORT === 465,
      requireTLS: config.SMTP_PORT === 587,
      ...(config.SMTP_USERNAME
        ? { auth: { user: config.SMTP_USERNAME, pass: config.SMTP_PASSWORD } }
        : {}),
    });
  }
  return _transport;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fromAddress(config: Env): string {
  const email = (config.SES_FROM_EMAIL || "noreply@skoutai.io").trim();
  // Prefer a friendly display name in clients; SES still validates the address.
  if (email.includes("<")) return email;
  return `Skout AI <${email}>`;
}

export function renderTransactionalLayout(opts: {
  preheader: string;
  title: string;
  bodyHtml: string;
  footerNote?: string;
}): string {
  const preheader = escapeHtml(opts.preheader);
  const title = escapeHtml(opts.title);
  const footer =
    opts.footerNote ??
    "You're receiving this because of an action on your Skout AI workspace.";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="x-apple-disable-message-reformatting" />
  <title>${title}</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f5;color:#18181b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${preheader}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f4f4f5;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;overflow:hidden;">
          <tr>
            <td style="padding:20px 28px;background:#09090b;color:#fafafa;">
              <div style="font-size:13px;letter-spacing:0.08em;text-transform:uppercase;opacity:0.7;margin-bottom:6px;">Skout AI</div>
              <div style="font-size:20px;font-weight:700;line-height:1.3;">${title}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;font-size:15px;line-height:1.6;color:#27272a;">
              ${opts.bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px 24px;border-top:1px solid #f4f4f5;font-size:12px;line-height:1.5;color:#71717a;">
              ${escapeHtml(footer)}
            </td>
          </tr>
        </table>
        <div style="max-width:560px;margin-top:16px;font-size:11px;color:#a1a1aa;text-align:center;">
          © ${new Date().getUTCFullYear()} Skout AI
        </div>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function ctaButton(href: string, label: string): string {
  return `<a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 22px;background:#09090b;color:#fafafa;text-decoration:none;border-radius:8px;font-weight:600;font-size:14px;">${escapeHtml(label)}</a>`;
}

/**
 * Sends a transactional email via SES SMTP when configured.
 * Returns `{ sent: false }` (no throw) when SMTP_HOST is unset so callers can
 * still return invite/OTP payloads and surface a copyable link in the UI.
 * Throws when SMTP is configured but delivery fails.
 */
/**
 * Sends through Resend when RESEND_API_KEY is set (decided 2026-10-06), otherwise through SMTP.
 * Every caller (invites, notifications, COPS) goes through here, so the provider is swapped in one place.
 */
export async function sendMail(config: Env, opts: MailOptions): Promise<SendMailResult> {
  if (config.RESEND_API_KEY) {
    return sendViaResendApi(config, opts);
  }
  const transport = getTransport(config);
  if (!transport) {
    log.warn("SMTP_HOST not set — email not sent", { to: opts.to, subject: opts.subject });
    return { sent: false };
  }

  // Placeholder credentials from CDK — treat as unconfigured so invites still succeed.
  if (
    !config.SMTP_USERNAME ||
    config.SMTP_USERNAME === "replace-me" ||
    !config.SMTP_PASSWORD ||
    config.SMTP_PASSWORD === "replace-me"
  ) {
    log.warn("SMTP credentials not configured — email not sent", {
      to: opts.to,
      subject: opts.subject,
    });
    return { sent: false };
  }

  const from = fromAddress(config);

  try {
    const info = await transport.sendMail({
      from,
      to: opts.to,
      subject: opts.subject,
      text: opts.text,
      html: opts.html,
      ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
    });
    log.info("system email sent", {
      to: opts.to,
      subject: opts.subject,
      messageId: info.messageId,
    });
    return { sent: true, messageId: info.messageId };
  } catch (err: unknown) {
    const e = err as { message?: string; code?: string; response?: string; responseCode?: number };
    log.error("system email failed", err, {
      to: opts.to,
      from,
      smtpHost: config.SMTP_HOST,
      smtpPort: config.SMTP_PORT,
      code: e.code,
      responseCode: e.responseCode,
    });
    throw err;
  }
}

export function buildInviteEmail(opts: {
  to: string;
  inviterName: string;
  workspaceName: string;
  role: string;
  acceptUrl: string;
  /** "customerops" for invites sent from the ops portal (COPS-15). */
  product?: "customerops";
}): MailOptions {
  const ops = opts.product === "customerops";
  const productName = ops ? "Skout CustomerOps" : "Skout AI";
  const inviter = escapeHtml(opts.inviterName);
  const workspace = escapeHtml(opts.workspaceName);
  const role = escapeHtml(opts.role);

  const bodyHtml = `
    <p style="margin:0 0 16px;">Hi,</p>
    <p style="margin:0 0 16px;"><strong>${inviter}</strong> invited you to join <strong>${workspace}</strong> on ${productName} as a <strong>${role}</strong>.</p>
    <p style="margin:0 0 24px;">${ops ? "Accept the invitation to work customer accounts, deals, onboarding and billing with your team." : "Accept the invitation to access prospects, sequences, and inbox with your team."}</p>
    <p style="margin:0 0 8px;">${ctaButton(opts.acceptUrl, "Accept invitation")}</p>
    <p style="margin:20px 0 0;font-size:12px;color:#71717a;word-break:break-all;">Or paste this link into your browser:<br /><a href="${escapeHtml(opts.acceptUrl)}" style="color:#3f3f46;">${escapeHtml(opts.acceptUrl)}</a></p>
    <p style="margin:20px 0 0;font-size:12px;color:#71717a;">This link expires in 7 days. If you weren't expecting this email, you can ignore it.</p>
  `;

  return {
    to: opts.to,
    subject: `Join ${opts.workspaceName} on ${productName}`,
    text: [
      `${opts.inviterName} invited you to join "${opts.workspaceName}" as a ${opts.role}.`,
      "",
      `Accept your invitation: ${opts.acceptUrl}`,
      "",
      "This link expires in 7 days.",
      "If you weren't expecting this email, you can ignore it.",
    ].join("\n"),
    html: renderTransactionalLayout({
      preheader: `${opts.inviterName} invited you to ${opts.workspaceName}`,
      title: "You're invited",
      bodyHtml,
    }),
  };
}

export function buildOtpEmail(opts: {
  to: string;
  otp: string;
  workspaceName: string;
  expiresInMinutes: number;
  product?: "customerops";
}): MailOptions {
  const productName = opts.product === "customerops" ? "Skout CustomerOps" : "Skout AI";
  const workspace = escapeHtml(opts.workspaceName);
  const otp = escapeHtml(opts.otp);

  const bodyHtml = `
    <p style="margin:0 0 16px;">Use this code to join <strong>${workspace}</strong> on ${productName}:</p>
    <div style="margin:8px 0 24px;text-align:center;">
      <div style="display:inline-block;padding:16px 28px;background:#f4f4f5;border:1px solid #e4e4e7;border-radius:10px;font-size:32px;font-weight:700;letter-spacing:0.35em;color:#09090b;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">
        ${otp}
      </div>
    </div>
    <p style="margin:0;font-size:13px;color:#71717a;">Expires in ${opts.expiresInMinutes} minutes. Never share this code with anyone.</p>
  `;

  return {
    to: opts.to,
    subject: `Your ${productName} code: ${opts.otp}`,
    text: [
      `Your Skout verification code is: ${opts.otp}`,
      "",
      `This code expires in ${opts.expiresInMinutes} minutes.`,
      "Do not share this code with anyone.",
    ].join("\n"),
    html: renderTransactionalLayout({
      preheader: `Your verification code is ${opts.otp}`,
      title: "Verification code",
      bodyHtml,
      footerNote: "If you didn't request this code, you can safely ignore this email.",
    }),
  };
}

/** AUTH-BE-15 — own-auth code mail. The code is only in the body, never the subject
 *  (sendMail logs the subject). */
export function buildAuthCodeEmail(opts: {
  to: string;
  code: string;
  title: string;
  intro: string;
  expiresInMinutes: number;
}): MailOptions {
  const code = escapeHtml(opts.code);
  const bodyHtml = `
    <p style="margin:0 0 16px;">${escapeHtml(opts.intro)}</p>
    <div style="margin:8px 0 24px;text-align:center;">
      <div style="display:inline-block;padding:16px 28px;background:#f4f4f5;border:1px solid #e4e4e7;border-radius:10px;font-size:32px;font-weight:700;letter-spacing:0.35em;color:#09090b;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">
        ${code}
      </div>
    </div>
    <p style="margin:0;font-size:13px;color:#71717a;">Expires in ${opts.expiresInMinutes} minutes. Never share this code with anyone.</p>
  `;
  return {
    to: opts.to,
    subject: opts.title,
    text: [
      opts.intro,
      "",
      `Code: ${opts.code}`,
      "",
      `This code expires in ${opts.expiresInMinutes} minutes.`,
      "Do not share this code with anyone.",
    ].join("\n"),
    html: renderTransactionalLayout({
      preheader: opts.title,
      title: opts.title,
      bodyHtml,
      footerNote: "If you didn't request this code, you can safely ignore this email.",
    }),
  };
}

/** AUTH-BE-15 — verify-email and password-reset links. The URL stays in the body only. */
export function buildAuthLinkEmail(opts: {
  to: string;
  url: string;
  title: string;
  intro: string;
  buttonLabel: string;
  expiresInMinutes: number;
}): MailOptions {
  const bodyHtml = `
    <p style="margin:0 0 16px;">${escapeHtml(opts.intro)}</p>
    <p style="margin:0 0 8px;">${ctaButton(opts.url, opts.buttonLabel)}</p>
    <p style="margin:20px 0 0;font-size:12px;color:#71717a;word-break:break-all;">Or paste this link into your browser:<br /><a href="${escapeHtml(opts.url)}" style="color:#3f3f46;">${escapeHtml(opts.url)}</a></p>
    <p style="margin:20px 0 0;font-size:12px;color:#71717a;">This link expires in ${opts.expiresInMinutes} minutes.</p>
  `;
  return {
    to: opts.to,
    subject: opts.title,
    text: [
      opts.intro,
      "",
      `Link: ${opts.url}`,
      "",
      `This link expires in ${opts.expiresInMinutes} minutes.`,
      "If you didn't request this, you can ignore this email.",
    ].join("\n"),
    html: renderTransactionalLayout({
      preheader: opts.title,
      title: opts.title,
      bodyHtml,
      footerNote: "If you didn't request this, you can safely ignore this email.",
    }),
  };
}

/** Early access approval: the single-use invite code plus a link that pre-fills it. */
export function buildEarlyAccessEmail(opts: { to: string; code: string; url: string; expiresAt: Date }): MailOptions {
  const title = "Your Skout AI early access is ready";
  const expires = opts.expiresAt.toUTCString().replace(/ \d\d:\d\d:\d\d GMT$/, "");
  const bodyHtml = `
    <p style="margin:0 0 16px;">You're in. Use this invite code to unlock your Skout AI workspace:</p>
    <p style="margin:0 0 20px;font-size:24px;font-weight:600;letter-spacing:4px;font-family:monospace;">${escapeHtml(opts.code)}</p>
    <p style="margin:0 0 8px;">${ctaButton(opts.url, "Unlock Skout AI")}</p>
    <p style="margin:20px 0 0;font-size:12px;color:#71717a;">The code works once and expires on ${escapeHtml(expires)}.</p>
  `;
  return {
    to: opts.to,
    subject: title,
    text: [
      "You're in. Use this invite code to unlock your Skout AI workspace:",
      "",
      opts.code,
      "",
      `Or open: ${opts.url}`,
      "",
      `The code works once and expires on ${expires}.`,
    ].join("\n"),
    html: renderTransactionalLayout({
      preheader: title,
      title,
      bodyHtml,
      footerNote: "You're getting this because you requested early access to Skout AI.",
    }),
  };
}

function simpleNotice(opts: { to: string; title: string; paragraphs: string[]; cta?: { url: string; label: string } }): MailOptions {
  const bodyHtml =
    opts.paragraphs.map((p) => `<p style="margin:0 0 16px;">${escapeHtml(p)}</p>`).join("") +
    (opts.cta ? `<p style="margin:8px 0 0;">${ctaButton(opts.cta.url, opts.cta.label)}</p>` : "");
  return {
    to: opts.to,
    subject: opts.title,
    text: [...opts.paragraphs, ...(opts.cta ? ["", `${opts.cta.label}: ${opts.cta.url}`] : [])].join("\n"),
    html: renderTransactionalLayout({ preheader: opts.title, title: opts.title, bodyHtml }),
  };
}

export function buildAccountDeletedEmail(opts: { to: string }): MailOptions {
  return simpleNotice({
    to: opts.to,
    title: "Your Skout AI account has been deleted",
    paragraphs: [
      "Your Skout AI account and personal data have been deleted, as you asked.",
      "If you didn't ask for this, contact support right away.",
    ],
  });
}

export function buildDeletionRequestReceivedEmail(opts: { to: string }): MailOptions {
  return simpleNotice({
    to: opts.to,
    title: "We received your account deletion request",
    paragraphs: [
      "Because you own a workspace, our team reviews account deletion requests before anything is removed.",
      "We'll email you when the review is done. You can cancel the request any time from Settings > Account.",
    ],
  });
}

/** `ownershipMoved`: the approval handed at least one workspace to a teammate (default true). */
export function buildDeletionApprovedEmail(opts: { to: string; executeAfter: Date; cancelUrl: string; ownershipMoved?: boolean }): MailOptions {
  const when = opts.executeAfter.toUTCString();
  return simpleNotice({
    to: opts.to,
    title: "Your account deletion request was approved",
    paragraphs: [
      `Your account will be deleted on or after ${when}.`,
      "Changed your mind? You can cancel until then.",
      ...(opts.ownershipMoved === false
        ? []
        : ["Ownership of your workspaces has already moved to a teammate; cancelling won't move it back."]),
    ],
    cta: { url: opts.cancelUrl, label: "Cancel deletion" },
  });
}

export function buildDeletionRejectedEmail(opts: { to: string; note: string }): MailOptions {
  return simpleNotice({
    to: opts.to,
    title: "Your account deletion request was not approved",
    paragraphs: ["We couldn't approve your account deletion request.", opts.note],
  });
}

async function sendViaResendApi(config: Env, opts: MailOptions): Promise<SendMailResult> {
  const from = config.RESEND_FROM ?? config.SES_FROM_EMAIL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [opts.to],
        subject: opts.subject,
        text: opts.text,
        html: opts.html,
        ...(opts.attachments?.length ? { attachments: opts.attachments.map((a) => ({ filename: a.filename, content: a.content.toString("base64"), content_type: a.contentType })) } : {}),
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`resend responded ${res.status}`);
    const body = (await res.json()) as { id?: string };
    return { sent: true, messageId: body.id };
  } finally {
    clearTimeout(timer);
  }
}
