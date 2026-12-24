import nodemailer from "nodemailer";
import { promises as dns } from "dns";

/**
 * Outgoing email (verification codes, password reset links) over SMTP.
 *
 * Configure with environment variables:
 *   SMTP_HOST, SMTP_PORT (default 587), SMTP_USER, SMTP_PASS, SMTP_FROM
 *   SMTP_SECURE=true for port 465.
 * Works with any SMTP provider (Gmail app password, Brevo, Resend, SendGrid, Mailgun, ...).
 *
 * Local development without SMTP: set EMAIL_DEV_MODE=true to print emails to the console and
 * let the API return codes for testing. That mode is opt-in and never active in production;
 * without it, a server with no SMTP refuses to send (fail closed).
 *
 * Everything is read from process.env when called, not at import time: server.ts loads .env
 * and sets NODE_ENV only after its imports have run.
 */

const isProduction = () => process.env.NODE_ENV === "production";
const smtpConfigured = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);

/** Dev-only console mode: explicit opt-in, and never in production. */
export const emailIsSimulated = () => !smtpConfigured() && !isProduction() && process.env.EMAIL_DEV_MODE === "true";

/** True when this server can deliver email (SMTP), or prints it in opt-in dev mode. */
export const canSendEmail = () => smtpConfigured() || emailIsSimulated();

export function describeMailer(): string {
  if (smtpConfigured()) return `SMTP ${process.env.SMTP_HOST}`;
  if (emailIsSimulated()) return "console (EMAIL_DEV_MODE=true, dev only)";
  return "NOT CONFIGURED: email sign-up and password reset are unavailable (set SMTP_*, or EMAIL_DEV_MODE=true for local dev)";
}

export class EmailNotConfiguredError extends Error {
  constructor() {
    super("Email delivery is not configured on this server.");
    this.name = "EmailNotConfiguredError";
  }
}

type Transporter = ReturnType<typeof nodemailer.createTransport>;
let transporter: Transporter | null = null;
let transporterKey = "";
function getTransporter(): Transporter | null {
  if (!smtpConfigured()) return null;
  const key = [process.env.SMTP_HOST, process.env.SMTP_PORT, process.env.SMTP_USER, process.env.SMTP_SECURE].join("|");
  if (!transporter || key !== transporterKey) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === "true" || Number(process.env.SMTP_PORT) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    transporterKey = key;
  }
  return transporter;
}

async function send(to: string, subject: string, text: string, html: string) {
  const smtp = getTransporter();
  if (smtp) {
    await smtp.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, text, html });
    return;
  }
  if (emailIsSimulated()) {
    console.log(`\n[EMAIL to ${to}] ${subject}\n${text}\n`);
    return;
  }
  throw new EmailNotConfiguredError();
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

const shell = (body: string) =>
  `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1e293b">
     <h2 style="margin:0 0 16px;color:#4f46e5">DuplexPro</h2>${body}
     <p style="margin-top:24px;font-size:12px;color:#64748b">If you didn't request this, you can ignore this email.</p>
   </div>`;

export function sendVerificationCode(to: string, code: string, minutes: number) {
  return send(
    to,
    `${code} is your DuplexPro verification code`,
    `Your DuplexPro verification code is ${code}. It expires in ${minutes} minutes.`,
    shell(`<p>Your verification code is:</p>
           <p style="font-size:32px;font-weight:700;letter-spacing:8px;margin:16px 0">${escapeHtml(code)}</p>
           <p>It expires in ${minutes} minutes.</p>`),
  );
}

export function sendPasswordResetLink(to: string, link: string, minutes: number) {
  return send(
    to,
    "Reset your DuplexPro password",
    `Reset your DuplexPro password: ${link}\nThis link expires in ${minutes} minutes.`,
    shell(`<p>Click below to choose a new password. The link expires in ${minutes} minutes.</p>
           <p><a href="${escapeHtml(link)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">Reset password</a></p>`),
  );
}

/**
 * Does the email's domain exist and accept mail? Catches typos and made-up domains
 * (gmial.con, abc@xyz.qq) instantly. It cannot tell whether the mailbox itself exists:
 * only the emailed code proves that.
 * Returns false only on a definite "no such domain"; DNS outages are allowed through.
 */
export async function emailDomainAcceptsMail(email: string): Promise<boolean> {
  const domain = email.split("@")[1];
  if (!domain) return false;

  // The OS resolver (getaddrinfo). Used when Node's own DNS client can't reach a server
  // (e.g. a local proxy/VPN on 127.0.0.1) and for the RFC 5321 "no MX, use the A record" fallback.
  const osResolves = async () => {
    try {
      await dns.lookup(domain);
      return true;
    } catch (err: any) {
      return !(err?.code === "ENOTFOUND" || err?.code === "EAI_NONAME" || err?.code === "EAI_NODATA");
    }
  };

  try {
    const mx = await dns.resolveMx(domain);
    // RFC 7505 "null MX" (a single record with exchange ".") means the domain accepts no mail.
    if (mx.length === 1 && (mx[0].exchange === "" || mx[0].exchange === ".")) return false;
    if (mx.length > 0) return true;
    return osResolves();
  } catch (err: any) {
    if (err?.code === "ENOTFOUND") return false; // the domain does not exist
    // ENODATA: the domain exists but has no MX, so mail goes to its A record.
    // Anything else (refused, timeout, server failure) is our DNS problem, not the user's:
    // ask the OS resolver, which fails open if it is unavailable too.
    return osResolves();
  }
}
