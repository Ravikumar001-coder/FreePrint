/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * DuplexPro — Express + Prisma Backend
 * PRD-compliant implementation with:
 *  - Password complexity enforcement (FR-AUTH-001)
 *  - bcrypt cost factor 12 (FR-AUTH-003)
 *  - Account lockout after 5 failed attempts (FR-AUTH-002)
 *  - Password reset via token (FR-AUTH-003)
 *  - Profile management (FR-AUTH-004)
 *  - GDPR account deletion (FR-AUTH-004)
 *  - Data export (FR-AUTH-004)
 *  - File size enforcement 25MB (FR-UPLOAD-001)
 *  - Custom preset limit per plan (FR-PRESET-002)
 *  - Admin user suspend/unsuspend (FR-ADMIN-001)
 *  - Rate limit 500 dev / 100 prod (NFR-SEC-09)
 */

import express from "express";
import path from "path";
import fs from "fs";
import dotenv from "dotenv";
const isProduction = process.argv[1] && process.argv[1].endsWith('server.cjs');
process.env.NODE_ENV = isProduction ? 'production' : 'development';
dotenv.config();
import { GoogleGenAI, Type } from "@google/genai";
import { createServer as createViteServer } from "vite";
import cors from "cors";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { OAuth2Client } from 'google-auth-library';
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import crypto from "crypto";
import { PrismaClient } from "@prisma/client";
import multer from "multer";
import CloudConvert from "cloudconvert";
import { sendVerificationCode, sendPasswordResetLink, emailDomainAcceptsMail, canSendEmail, emailIsSimulated, describeMailer } from "./mailer";
import { firebaseEnabled, verifyFirebaseIdToken, describeFirebase } from "./firebaseAdmin";

const prismaClientSingleton = () => {
  return new PrismaClient();
};

declare const globalThis: {
  prismaGlobal: ReturnType<typeof prismaClientSingleton>;
} & typeof global;

const prisma = globalThis.prismaGlobal ?? prismaClientSingleton();

if (process.env.NODE_ENV !== 'production') globalThis.prismaGlobal = prisma;

// Environment variables loaded at top of file

const app = express();
app.set('trust proxy', 1); // Trust first proxy (Render load balancer)
const PORT = process.env.PORT || 3000;

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });
const cloudConvert = process.env.CLOUDCONVERT_API_KEY ? new CloudConvert(process.env.CLOUDCONVERT_API_KEY) : null;

// ── Security Headers ────────────────────────────────────────────────────────
app.use(express.json({ limit: '30mb' })); // allow body up to 30MB for metadata
app.use(cors());
app.use(helmet({ 
  contentSecurityPolicy: false,
  crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" }
})); // CSP disabled for Vite HMR compat, COOP allows Google Auth popups

// ── Rate Limiting ───────────────────────────────────────────────────────────
// In development/test, use a higher limit so automated tests don't get throttled
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: process.env.NODE_ENV === 'production' ? 100 : 500,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests from this IP, please try again after 15 minutes" }
});
app.use('/api/', apiLimiter);

// ── JWT + Google OAuth ──────────────────────────────────────────────────────
const JWT_SECRET = process.env.JWT_SECRET || 'super-secret-key-change-in-production';
if (process.env.NODE_ENV === 'production' && JWT_SECRET === 'super-secret-key-change-in-production') {
  console.error('⚠️  FATAL: JWT_SECRET environment variable not set in production! Exiting.');
  process.exit(1);
}

const GOOGLE_CLIENT_ID = process.env.VITE_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || 'dummy_client_id';
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

// ── Gemini AI ───────────────────────────────────────────────────────────────
const apiKey = process.env.GEMINI_API_KEY;
let ai: GoogleGenAI | null = null;
if (apiKey) {
  ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });
} else {
  console.warn("GEMINI_API_KEY not defined. AI panel will operate in offline mode.");
}

function getGemini(): GoogleGenAI {
  if (!ai) throw new Error("GEMINI_API_KEY environment variable is missing.");
  return ai;
}

// ── Password Complexity Validation (FR-AUTH-001) ────────────────────────────
const PASSWORD_REGEX = /^(?=.*[A-Z])(?=.*[0-9])(?=.*[^A-Za-z0-9]).{8,}$/;
function validatePassword(password: string): { valid: boolean; message: string } {
  if (!password || password.length < 8)
    return { valid: false, message: "Password must be at least 8 characters." };
  if (!/[A-Z]/.test(password))
    return { valid: false, message: "Password must contain at least one uppercase letter." };
  if (!/[0-9]/.test(password))
    return { valid: false, message: "Password must contain at least one number." };
  if (!/[^A-Za-z0-9]/.test(password))
    return { valid: false, message: "Password must contain at least one special character (!@#$%^&* etc.)." };
  return { valid: true, message: "OK" };
}

// ── Plan helpers ────────────────────────────────────────────────────────────
// user.subscription_id holds a plan SLUG ('free', 'pro', 'elite', ...); older rows may use 'plan-<slug>'.
const isFreeSubscription = (sid?: string | null) => !sid || sid === 'free' || sid === 'plan-free';

/**
 * The plan a user's subscription_id points at. Older rows hold the plan uuid or "plan-<slug>",
 * newer ones the slug; null means the Free plan. An id that matches no plan (e.g. a plan removed
 * before deletion was guarded) also falls back to Free, so limits are never looked up as "none".
 */
async function findPlanForSubscription(subscriptionId?: string | null) {
  const sid = (subscriptionId || '').trim();
  if (sid && !isFreeSubscription(sid)) {
    const slug = sid.replace(/^plan-/, '');
    const plan = await prisma.subscriptionPlan.findFirst({ where: { OR: [{ plan_slug: slug }, { plan_id: sid }] } });
    if (plan) return plan;
  }
  return prisma.subscriptionPlan.findUnique({ where: { plan_slug: 'free' } });
}

// ── Email normalisation ────────────────────────────────────────────────────
// New emails are stored lower-case. Lookups are case-insensitive so accounts created
// before normalisation (mixed-case rows) still match, whatever case the client sends.
// RFC 5321 caps an address at 254 characters; anything longer is treated as missing.
const normalizeEmail = (email: unknown): string => {
  if (typeof email !== 'string') return '';
  const e = email.trim().toLowerCase();
  return e.length <= 254 ? e : '';
};

/** All users whose email equals `email` ignoring case (more than one only for legacy duplicates). */
async function findUserIdsByEmailInsensitive(email: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ user_id: string }[]>`SELECT user_id FROM "User" WHERE lower(email) = ${email} LIMIT 5`;
  return rows.map(r => r.user_id);
}

async function findUserByEmail(rawEmail: unknown, include?: any): Promise<any> {
  const email = normalizeEmail(rawEmail);
  if (!email) return null;
  const exact = await prisma.user.findUnique({ where: { email }, ...(include && { include }) });
  if (exact) return exact;
  const ids = await findUserIdsByEmailInsensitive(email);
  // Legacy rows that differ only by case are ambiguous: refuse rather than guess which account to open.
  if (ids.length !== 1) {
    if (ids.length > 1) console.warn(`[AUTH] ${ids.length} accounts share an email ignoring case; manual merge required.`);
    return null;
  }
  return prisma.user.findUnique({ where: { user_id: ids[0] }, ...(include && { include }) });
}

// Compared against when an email has no password, so unknown and known emails take the same time.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('timing-equaliser-not-a-real-password', 12);

// ── In-Memory Account Lockout Tracker (FR-AUTH-002) ────────────────────────
// Key: email, Value: { attempts, lockedUntil }
const loginAttemptTracker = new Map<string, { attempts: number; lockedUntil: number }>();
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

function checkLockout(email: string): { locked: boolean; message: string } {
  const record = loginAttemptTracker.get(email);
  if (!record) return { locked: false, message: '' };
  if (record.lockedUntil > Date.now()) {
    const remaining = Math.ceil((record.lockedUntil - Date.now()) / 60000);
    return { locked: true, message: `Account locked. Try again in ${remaining} minute(s).` };
  }
  return { locked: false, message: '' };
}

function recordFailedLogin(email: string): void {
  const record = loginAttemptTracker.get(email) || { attempts: 0, lockedUntil: 0 };
  record.attempts += 1;
  if (record.attempts >= MAX_LOGIN_ATTEMPTS) {
    record.lockedUntil = Date.now() + LOCKOUT_DURATION_MS;
    console.warn(`[SECURITY] Account locked for ${email} after ${record.attempts} failed attempts.`);
  }
  loginAttemptTracker.set(email, record);
}

function clearLoginAttempts(email: string): void {
  loginAttemptTracker.delete(email);
}

// ── In-Memory Password Reset Token Store (FR-AUTH-003) ─────────────────────
// Key: token, Value: { email, expires }
const passwordResetTokens = new Map<string, { email: string; expires: number }>();

// ── Email verification codes ───────────────────────────────────────────────
// Key: lower-cased email. Codes are stored hashed, expire, and allow a few guesses.
const VERIFY_CODE_TTL_MIN = 15;
const VERIFY_MAX_ATTEMPTS = 5;
const VERIFY_RESEND_COOLDOWN_MS = 60_000;
// Per-account limits that survive issuing a new code (so new codes don't reset the guess budget).
const VERIFY_WINDOW_MS = 60 * 60_000;
const VERIFY_MAX_FAILS_PER_WINDOW = 10;
const VERIFY_MAX_CODES_PER_WINDOW = 5;
const verifyLimits = new Map<string, { windowStart: number; fails: number; codesSent: number }>();
function verifyLimitsFor(key: string) {
  const now = Date.now();
  let l = verifyLimits.get(key);
  if (!l || now - l.windowStart > VERIFY_WINDOW_MS) {
    l = { windowStart: now, fails: 0, codesSent: 0 };
    verifyLimits.set(key, l);
  }
  return l;
}
const minutesUntilWindowEnds = (l: { windowStart: number }) => Math.max(1, Math.ceil((l.windowStart + VERIFY_WINDOW_MS - Date.now()) / 60_000));
class TooManyCodesError extends Error {
  constructor(public minutes: number) { super(`Too many codes requested. Try again in ${minutes} minute(s).`); }
}
// Each pending verification has an opaque session token, given only to whoever just registered or
// proved the password at login. Verifying and resending require it, so a stranger who merely knows
// the email can't burn the account's guess or resend budget (lockout abuse).
// devCode is kept only in EMAIL_DEV_MODE (emailIsSimulated()), where it is shown to the tester anyway.
const verificationCodes = new Map<string, {
  hash: string; expires: number; attempts: number; sentAt: number; sessionToken: string; devCode?: string;
}>();
const hashCode = (code: string) => crypto.createHash('sha256').update(code).digest();
const tokensMatch = (a: unknown, b: string) =>
  typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Email a fresh 6-digit code, unless one was sent within the cooldown (then the earlier code stays
 * valid). The session token is kept across resends. `sendFailed` means the email didn't go out; the
 * entry stays so the user can resend immediately with the same token.
 */
async function issueVerificationCode(email: string): Promise<{ verificationToken: string; devCode?: string; sendFailed?: boolean }> {
  const key = normalizeEmail(email);
  const now = Date.now();
  const existing = verificationCodes.get(key);
  // The cooldown also covers a code that used up its guesses (it is kept, locked, not deleted).
  if (existing && existing.expires > now && now - existing.sentAt < VERIFY_RESEND_COOLDOWN_MS) {
    const usable = existing.devCode && existing.attempts < VERIFY_MAX_ATTEMPTS;
    return { verificationToken: existing.sessionToken, ...(usable && { devCode: existing.devCode }) };
  }
  const limits = verifyLimitsFor(key);
  if (limits.codesSent >= VERIFY_MAX_CODES_PER_WINDOW) throw new TooManyCodesError(minutesUntilWindowEnds(limits));
  limits.codesSent += 1;
  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  const entry = {
    hash: hashCode(code).toString('hex'), expires: now + VERIFY_CODE_TTL_MIN * 60_000, attempts: 0, sentAt: now,
    sessionToken: existing?.sessionToken ?? crypto.randomBytes(24).toString('hex'),
    ...(emailIsSimulated() && { devCode: code }),
  };
  verificationCodes.set(key, entry);
  try {
    await sendVerificationCode(email, code, VERIFY_CODE_TTL_MIN);
  } catch (err) {
    console.error("[EMAIL] Failed to send verification code:", err);
    entry.sentAt = 0; // allow an immediate resend
    return { verificationToken: entry.sessionToken, sendFailed: true };
  }
  return { verificationToken: entry.sessionToken, ...(emailIsSimulated() && { devCode: code }) };
}

/** Firebase ID tokens already used, or being used right now (sha256 of the signed part → expiry ms): each works once. */
const exchangedFirebaseTokens = new Map<string, number>();
/** A Firebase sign-in older than this can't start a session (allows time to click the email link). */
const FIREBASE_MAX_AUTH_AGE_S = 60 * 60;
/** Proof, from this server, that the browser knew an existing account's password (see /api/auth/firebase). */
const FIREBASE_LINK_PURPOSE = 'firebase-link';
/** Ties a link token to the password it proved: a reset or a Google link changes it and voids the token. */
const passwordDigest = (hash: string) => crypto.createHash('sha256').update(hash).digest('hex').slice(0, 32);
const signFirebaseLinkToken = (user: { user_id: string; email: string; password_hash: string | null; email_verified_at?: Date | null }) =>
  jwt.sign(
    { purpose: FIREBASE_LINK_PURPOSE, uid: user.user_id, sv: sessionVersionOf(user), ph: passwordDigest(user.password_hash || '') },
    JWT_SECRET,
    // Long enough to open the verification email; no longer.
    { expiresIn: FIREBASE_MAX_AUTH_AGE_S },
  );
/** True only if the token was issued for this account in its current state (same password, same session version, no Google link). */
function linkTokenMatches(token: unknown, user: { user_id: string; password_hash: string | null; oauth_provider_id?: string | null; email_verified_at?: Date | null }): boolean {
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  if (!user.password_hash || user.oauth_provider_id) return false;
  try {
    const d: any = jwt.verify(token, JWT_SECRET);
    return d?.purpose === FIREBASE_LINK_PURPOSE && d.uid === user.user_id
      && d.sv === sessionVersionOf(user) && d.ph === passwordDigest(user.password_hash);
  } catch {
    return false;
  }
}

// Drop expired entries so these in-memory maps can't grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const [k, exp] of exchangedFirebaseTokens) if (exp < now) exchangedFirebaseTokens.delete(k);
  for (const [k, v] of verificationCodes) if (v.expires + VERIFY_WINDOW_MS < now) verificationCodes.delete(k);
  for (const [k, v] of verifyLimits) if (now - v.windowStart > VERIFY_WINDOW_MS) verifyLimits.delete(k);
  for (const [k, v] of passwordResetTokens) if (v.expires < now) passwordResetTokens.delete(k);
}, 10 * 60_000).unref();

/** Trusted origin for links in emails. Never derived from request headers (Host header poisoning). */
function appOrigin(req: any): string | null {
  const configured = process.env.APP_URL;
  if (configured && configured !== 'MY_APP_URL') {
    try {
      return new URL(configured).origin;
    } catch {
      console.error('[CONFIG] APP_URL is not a valid URL:', configured);
    }
  }
  // Development convenience only.
  return process.env.NODE_ENV !== 'production' ? `${req.protocol}://${req.get('host')}` : null;
}

/** Reserved test domains (RFC 2606/6761) skip the DNS check on dev servers so e2e tests work offline. */
const isReservedTestDomain = (email: string) =>
  process.env.NODE_ENV !== 'production' && /@([a-z0-9-]+\.)*(example\.(com|net|org)|test|localhost|invalid)$/.test(email);

const EMAIL_UNAVAILABLE = "Email sign-up is temporarily unavailable because this server can't send email. Please continue with Google.";

// ── Session tokens ──────────────────────────────────────────────────────────
// Every JWT carries `sv` (session version) = the user's email_verified_at in ms (0 when unset),
// read from the same row as the password hash that was verified. Linking Google to a local
// account changes email_verified_at, so every token signed against the old value — including
// one from a login racing the link — stops matching and is rejected. Exact match, no clock
// granularity. (Uses an existing column, so no schema migration is needed.)
const sessionVersionOf = (user: { email_verified_at?: Date | null }) => user.email_verified_at ? user.email_verified_at.getTime() : 0;
function signSessionToken(user: { user_id: string; email: string; email_verified_at?: Date | null }, extra: Record<string, unknown> = {}, expiresIn: string = '7d') {
  return jwt.sign({ id: user.user_id, email: user.email, sv: sessionVersionOf(user), ...extra }, JWT_SECRET, { expiresIn } as any);
}

// ── Auth Middleware ─────────────────────────────────────────────────────────
const authenticateToken = (req: any, res: any, next: any) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (token == null) return res.status(401).json({ error: "Unauthorized: Missing Token" });
  jwt.verify(token, JWT_SECRET, async (err: any, decodedUser: any) => {
    if (err) return res.status(403).json({ error: "Forbidden: Invalid or Expired Token" });
    // Other tokens signed with the same secret (e.g. Firebase link tokens) are not sessions.
    if (decodedUser?.purpose || typeof decodedUser?.id !== 'string') return res.status(403).json({ error: "Forbidden: Invalid or Expired Token" });
    
    try {
      const user = await prisma.user.findUnique({
        where: { user_id: decodedUser.id },
        select: { user_id: true, email: true, status: true, role_id: true, email_verified: true, email_verified_at: true }
      });
      
      if (!user) {
        return res.status(401).json({ error: "Unauthorized: User not found" });
      }

      // Revoked if the account's session version changed since signing (e.g. a verified Google
      // sign-in took over a local account). Tokens from before `sv` existed count as version 0,
      // so they keep working for accounts that were never re-verified.
      if ((typeof decodedUser.sv === 'number' ? decodedUser.sv : 0) !== sessionVersionOf(user)) {
        return res.status(403).json({ error: "Forbidden: Invalid or Expired Token" });
      }

      // Unverified accounts (including ones created before verification existed) must verify
      // at their next login before anything works. Admin impersonation is exempt.
      if (!user.email_verified && !decodedUser.impersonator) {
        return res.status(403).json({ error: "Please verify your email address to continue.", code: 'EMAIL_NOT_VERIFIED' });
      }
      
      if (user.status === 'suspended' || user.status === 'banned') {
        return res.status(403).json({ error: "Account suspended. Please contact support." });
      }
      
      req.user = decodedUser;
      next();
    } catch (dbErr) {
      console.error("Token DB Check Error:", dbErr);
      return res.status(500).json({ error: "Internal server error" });
    }
  });
};

// ── RBAC Middleware ─────────────────────────────────────────────────────────
const requireRole = (requiredRoleSlug: string) => {
  return async (req: any, res: any, next: any) => {
    try {
      const user = await prisma.user.findUnique({
        where: { user_id: req.user.id },
        include: { role: true }
      });
      if (!user || user.status !== 'active') {
        return res.status(403).json({ error: "Account inactive or not found" });
      }
      const userRoleSlug = user.role?.role_slug || 'user';
      if (userRoleSlug === requiredRoleSlug || userRoleSlug === 'admin' || userRoleSlug === 'superadmin') {
        req.fullUser = user;
        next();
      } else {
        return res.status(403).json({ error: `Forbidden: Requires ${requiredRoleSlug} privileges` });
      }
    } catch (error) {
      console.error("RBAC Check Error:", error);
      res.status(500).json({ error: "Server error during permission check" });
    }
  };
};

// ── Audit Log Writer ─────────────────────────────────────────────────────────
async function writeAuditLog(opts: {
  user_id?: string;
  action_type: string;
  action_category: string;
  table_name?: string;
  record_id?: string;
  old_values?: object;
  new_values?: object;
  severity: 'info' | 'warning' | 'critical';
  ip?: string;
  api_endpoint?: string;
  http_method?: string;
  notes?: string;
}) {
  try {
    await prisma.auditLog.create({
      data: {
        user_id: opts.user_id,
        action_type: opts.action_type,
        action_category: opts.action_category,
        table_name: opts.table_name,
        record_id: opts.record_id,
        old_values: opts.old_values ? JSON.stringify(opts.old_values) : undefined,
        new_values: opts.new_values ? JSON.stringify(opts.new_values) : undefined,
        severity: opts.severity,
        ip_address: opts.ip,
        api_endpoint: opts.api_endpoint,
        http_method: opts.http_method,
        notes: opts.notes,
      }
    });
  } catch (err) {
    // Never let audit log failure break the primary action
    console.error('[AuditLog] Failed to write audit entry:', err);
  }
}

// ════════════════════════════════════════════════════════════════════════════
// AUTHENTICATION ROUTES
// ════════════════════════════════════════════════════════════════════════════

// POST /api/auth/register — FR-AUTH-001
app.post('/api/auth/register', async (req, res) => {
  try {
    if (firebaseEnabled()) {
      // With Firebase on, sign-up goes through Firebase (which verifies the email). Local rows made here
      // would be unverified, and could squat someone else's address.
      return res.status(410).json({ error: "Sign-up has moved: please use the sign-up form again (refresh the page)." });
    }
    const { name, password } = req.body;
    const email = normalizeEmail(req.body.email);
    if (!name || !email || !password) return res.status(400).json({ error: "Missing fields" });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: "Please enter a valid email address." });

    // Password complexity validation (FR-AUTH-001)
    const pwCheck = validatePassword(password);
    if (!pwCheck.valid) return res.status(400).json({ error: pwCheck.message });

    const existingUser = (await findUserIdsByEmailInsensitive(email)).length > 0;
    if (existingUser) return res.status(400).json({ error: "This email is already registered. Try logging in, or reset your password." });

    if (!canSendEmail()) return res.status(503).json({ error: EMAIL_UNAVAILABLE });
    if (!isReservedTestDomain(email) && !(await emailDomainAcceptsMail(email))) {
      return res.status(400).json({ error: `"${email.split('@')[1]}" can't receive email. Check the address for typos (for example gmail.com).` });
    }

    // bcrypt cost factor 12 (FR-AUTH-003)
    const hashedPassword = await bcrypt.hash(password, 12);
    // Assign default 'student' role on registration
    const studentRole = await prisma.role.findFirst({ where: { role_slug: 'student' } });
    const newUser = await prisma.user.create({
      data: {
        full_name: name,
        email,
        username: email.split('@')[0] + Math.floor(Math.random() * 1000),
        password_hash: hashedPassword,
        status: "active",
        role_id: studentRole?.role_id,
      },
      include: { role: true }
    });

    // No session until the email is verified: send the code and let the client show the code step.
    const { verificationToken, devCode, sendFailed } = await issueVerificationCode(newUser.email);
    res.json({
      verification_required: true,
      email: newUser.email,
      verification_token: verificationToken,
      message: sendFailed
        ? "Account created, but we couldn't send the code. Use \"Resend code\" to try again."
        : `We sent a 6-digit code to ${newUser.email}.`,
      ...(devCode && { dev_code: devCode }),
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/auth/login — FR-AUTH-002 with lockout
app.post('/api/auth/login', async (req, res) => {
  try {
    const { password } = req.body;
    const email = normalizeEmail(req.body.email);
    if (!email || !password) return res.status(400).json({ error: "Missing credentials" });

    // Check account lockout (FR-AUTH-002)
    const lockStatus = checkLockout(email);
    if (lockStatus.locked) {
      return res.status(429).json({ error: lockStatus.message });
    }

    // Same response for unknown email and wrong password, so the endpoint can't be used to discover accounts.
    const rejectCredentials = () => {
      recordFailedLogin(email);
      const record = loginAttemptTracker.get(email);
      const remaining = MAX_LOGIN_ATTEMPTS - (record?.attempts || 0);
      return res.status(400).json({
        error: `Invalid credentials. ${remaining > 0 ? `${remaining} attempt(s) remaining before lockout.` : 'Account locked for 15 minutes.'}`
      });
    };

    const user = await findUserByEmail(req.body.email, { role: true });
    if (!user || !user.password_hash) {
      // Google-only accounts have no password; still hash-compare to keep timing uniform.
      await bcrypt.compare(String(password), DUMMY_PASSWORD_HASH);
      return rejectCredentials();
    }

    const validPassword = await bcrypt.compare(password, user.password_hash);
    if (!validPassword) return rejectCredentials();

    // Only reveal account status to someone who proved the password.
    if (user.status === 'suspended' || user.status === 'banned') {
      return res.status(403).json({ error: "Account suspended. Please contact support." });
    }

    if (!user.email_verified) {
      clearLoginAttempts(email);
      if (firebaseEnabled()) {
        // Email ownership is now proven by Firebase's verification link. The client creates the
        // Firebase account with this (just-checked) password and sends the link; once verified,
        // /api/auth/firebase links it to this account and drops the old unverified password.
        return res.status(403).json({
          error: "Please verify your email first. We'll email you a verification link.",
          code: 'FIREBASE_MIGRATION_REQUIRED',
          email: user.email,
          // Lets this browser (which just proved the password) connect the new Firebase sign-in to this account.
          link_token: signFirebaseLinkToken(user),
        });
      }
      if (!canSendEmail()) return res.status(503).json({ error: EMAIL_UNAVAILABLE });
      try {
        const { verificationToken, devCode, sendFailed } = await issueVerificationCode(user.email);
        return res.status(403).json({
          error: sendFailed
            ? `Please verify your email first. We couldn't send the code just now; use "Resend code".`
            : `Please verify your email first. We sent a 6-digit code to ${user.email}.`,
          code: 'EMAIL_NOT_VERIFIED',
          email: user.email,
          verification_token: verificationToken,
          ...(devCode && { dev_code: devCode }),
        });
      } catch (mailErr) {
        if (mailErr instanceof TooManyCodesError) return res.status(429).json({ error: mailErr.message });
        throw mailErr;
      }
    }

    // Successful login — clear lockout
    clearLoginAttempts(email);

    // Update last login
    await prisma.user.update({
      where: { user_id: user.user_id },
      data: { last_login_at: new Date(), failed_login_attempts: 0 }
    });

    // Audit log for admin logins
    if (user.role?.role_slug === 'admin' || user.role?.role_slug === 'superadmin') {
      await writeAuditLog({
        user_id: user.user_id,
        action_type: 'admin_login',
        action_category: 'authentication',
        table_name: 'User',
        record_id: user.user_id,
        severity: 'info',
        api_endpoint: '/api/auth/login',
        http_method: 'POST',
        notes: `Admin login for ${email}`,
      });
    }

    // Signed with the version read alongside the verified password hash (see signSessionToken).
    const token = signSessionToken(user);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password_hash: _, ...userWithoutPassword } = user;
    res.json({ token, user: userWithoutPassword });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// The owner's email is made admin when its ownership is proven (Google or Firebase verified it).
async function grantOwnerAdmin(user: any): Promise<any> {
  if (normalizeEmail(user.email) !== 'lxravi100@gmail.com' || user.role?.role_slug === 'admin') return user;
  let adminRole = await prisma.role.findUnique({ where: { role_slug: 'admin' } });
  if (!adminRole) {
    adminRole = await prisma.role.create({
      data: { role_name: 'Administrator', role_slug: 'admin', is_system_role: true, priority_level: 100 }
    });
  }
  return prisma.user.update({
    where: { user_id: user.user_id },
    data: { role_id: adminRole.role_id },
    include: { role: true }
  });
}

// POST /api/auth/check-email — format + "can this domain receive mail" check before sign-up.
// Says nothing about whether an account exists, so it can't be used to discover users.
app.post('/api/auth/check-email', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ ok: false, error: "Please enter a valid email address." });
    }
    if (!isReservedTestDomain(email) && !(await emailDomainAcceptsMail(email))) {
      return res.status(400).json({ ok: false, error: `"${email.split('@')[1]}" can't receive email. Check the address for typos (for example gmail.com).` });
    }
    res.json({ ok: true });
  } catch (error) {
    console.error(error);
    // Don't block sign-up on a DNS hiccup; Firebase's verification link is the real proof.
    res.json({ ok: true });
  }
});

// POST /api/auth/firebase — exchange a Firebase ID token (email/password, email verified) for a session
app.post('/api/auth/firebase', async (req, res) => {
  let reservedKey: string | null = null;
  let issued = false;
  try {
    if (!firebaseEnabled()) {
      return res.status(503).json({ error: "Email sign-in with Firebase is not configured on this server." });
    }
    const idToken = req.body?.id_token;
    if (typeof idToken !== 'string' || !idToken || idToken.length > 4096) {
      return res.status(400).json({ error: "Missing Firebase sign-in token." });
    }

    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(idToken);
    } catch (verifyErr: any) {
      console.warn("[AUTH] Firebase token rejected:", verifyErr?.code || verifyErr?.message);
      return res.status(401).json({ error: "Your sign-in expired or was rejected. Please log in again." });
    }

    // Only Firebase email/password accounts come through here; Google has its own route.
    if (decoded.firebase?.sign_in_provider !== 'password' || !decoded.email) {
      return res.status(400).json({ error: "Unsupported sign-in method." });
    }
    if (decoded.email_verified !== true) {
      return res.status(403).json({ error: "Please verify your email first: open the link we emailed you.", code: 'EMAIL_NOT_VERIFIED' });
    }
    // Only fresh sign-ins, and each token once: a leaked ID token can't be turned into a new session later.
    // Keyed on the signed part (header.payload): the signature's text can be re-encoded without
    // changing what it verifies, so it mustn't be part of the key.
    const tokenKey = crypto.createHash('sha256').update(idToken.split('.').slice(0, 2).join('.')).digest('hex');
    if (!decoded.auth_time || Date.now() / 1000 - decoded.auth_time > FIREBASE_MAX_AUTH_AGE_S || exchangedFirebaseTokens.has(tokenKey)) {
      return res.status(401).json({ error: "Your sign-in timed out. Please log in again." });
    }
    // Reserve it now, before anything else awaits, so two requests racing with one token can't both pass.
    exchangedFirebaseTokens.set(tokenKey, decoded.exp * 1000);
    reservedKey = tokenKey;

    const email = normalizeEmail(decoded.email);
    if (!email) return res.status(400).json({ error: "Invalid email address." });
    const requestedName = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 100) : '';
    let user = await findUserByEmail(email, { role: true });

    if (user && user.auth_provider !== 'firebase') {
      // An account that exists outside Firebase (password or Google). A verified Firebase email is
      // NOT enough to take it over: anyone can create a Firebase account for someone else's email,
      // and if the owner clicks the verification email Firebase sends them, that account becomes
      // verified with the stranger's password. So the first link needs proof from this browser that
      // it knew the account's password: the link token from /api/auth/login (FIREBASE_MIGRATION_REQUIRED).
      // The token must also match the account as it is now: same password, same session version, not
      // linked to Google since. A password reset or a Google link in between voids it.
      const linkRequired = () => res.status(409).json({
        error: "This email already has an account. Log in with that account's password, or continue with Google.",
        code: 'LINK_REQUIRED',
      });
      if (!linkTokenMatches(req.body?.link_token, user)) return linkRequired();
      // Proven: drop the old local password (Firebase holds the password now) and change
      // email_verified_at, the session version, so every token issued before this moment is revoked.
      // Conditional on the state just checked, so a Google link or reset landing in between wins.
      const linked = await prisma.user.updateMany({
        where: {
          user_id: user.user_id,
          password_hash: user.password_hash,
          oauth_provider_id: null,
          auth_provider: user.auth_provider,
          email_verified_at: user.email_verified_at,
        },
        data: {
          password_hash: null,
          email_verified: true,
          email_verified_at: new Date(),
          auth_provider: 'firebase',
          ...(!user.full_name && requestedName && { full_name: requestedName }),
        },
      });
      if (linked.count !== 1) return linkRequired();
      user = await prisma.user.findUnique({ where: { user_id: user.user_id }, include: { role: true } });
      if (!user) return linkRequired();
    }

    if (!user) {
      if ((await findUserIdsByEmailInsensitive(email)).length > 0) {
        // Legacy rows differing only by letter case: don't add a third account next to them.
        return res.status(409).json({ error: "This email needs attention from support before you can sign in." });
      }
      const studentRole = await prisma.role.findFirst({ where: { role_slug: 'student' } });
      user = await prisma.user.create({
        data: {
          email,
          full_name: requestedName || decoded.name || email.split('@')[0],
          username: email.split('@')[0] + '_' + Math.random().toString(36).substring(2, 6),
          auth_provider: 'firebase',
          email_verified: true,
          email_verified_at: new Date(),
          status: 'active',
          role_id: studentRole?.role_id,
        },
        include: { role: true },
      });
    }

    // No owner-admin grant here: Firebase only proves someone clicked a link sent to the address
    // (see above). The owner's admin role comes from the Google sign-in route.

    if (user.status === 'suspended' || user.status === 'banned') {
      return res.status(403).json({ error: "Account suspended. Please contact support." });
    }

    user = await prisma.user.update({
      where: { user_id: user.user_id },
      data: { last_login_at: new Date(), failed_login_attempts: 0 },
      include: { role: true },
    });

    const token = signSessionToken(user);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password_hash: _, ...userWithoutPassword } = user;
    issued = true;
    res.json({ token, user: userWithoutPassword });
  } catch (error) {
    console.error("Firebase Auth Error:", error);
    res.status(500).json({ error: "Sign-in failed. Please try again." });
  } finally {
    // A refused attempt (e.g. LINK_REQUIRED, then the client logs in and retries) may use the token again.
    if (reservedKey && !issued) exchangedFirebaseTokens.delete(reservedKey);
  }
});

// POST /api/auth/google — Google OAuth
app.post('/api/auth/google', async (req, res) => {
  try {
    const { credential } = req.body;
    if (!credential) return res.status(400).json({ error: "Missing Google credential" });
    if (!GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID === 'dummy_client_id') {
      return res.status(503).json({ error: "Google sign-in is not configured on this server." });
    }

    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID,
    });

    const payload = ticket.getPayload();
    if (!payload || !payload.email) {
      return res.status(400).json({ error: "Invalid Google payload" });
    }
    // An unverified Google email must not be linked to an existing account with that address.
    if (payload.email_verified === false) {
      return res.status(400).json({ error: "Your Google email address isn't verified. Verify it with Google, or sign up with email and password." });
    }

    const { name, sub, picture } = payload;
    const email = normalizeEmail(payload.email);
    let user = await findUserByEmail(payload.email, { role: true });

    if (user && user.oauth_provider_id && user.oauth_provider_id !== sub) {
      // The email is already linked to a different Google identity.
      return res.status(409).json({ error: "This email is linked to a different Google account." });
    }

    if (user && !user.oauth_provider_id) {
      // Linking Google to an existing local account. Registration never verified that email, so
      // whoever set the local password may not own the address (account pre-hijacking). Google has
      // now proven ownership: drop the unverified password and change email_verified_at, which is the
      // session version, so every previously issued token is revoked. The token signed below uses
      // the new version.
      user = await prisma.user.update({
        where: { user_id: user.user_id },
        data: {
          oauth_provider_id: sub,
          auth_provider: 'google',
          email_verified: true,
          email_verified_at: new Date(),
          ...(!user.email_verified && { password_hash: null }),
          ...(!user.avatar_url && picture && { avatar_url: picture }),
        },
        include: { role: true },
      });
    }

    if (!user) {
      const userRole = await prisma.role.findFirst({ where: { role_slug: 'student' } });
      const roleId = userRole ? userRole.role_id : undefined;

      user = await prisma.user.create({
        data: {
          email,
          username: email.split('@')[0] + '_' + Math.random().toString(36).substring(2, 6),
          full_name: name,
          avatar_url: picture,
          auth_provider: 'google',
          oauth_provider_id: sub,
          email_verified: true,
          email_verified_at: new Date(),
          status: 'active',
          role_id: roleId as string
        },
        include: { role: true }
      }) as any;
    }

    user = await grantOwnerAdmin(user);

    if (user!.status === 'suspended' || user!.status === 'banned') {
      return res.status(403).json({ error: "Account suspended. Please contact support." });
    }

    const token = signSessionToken(user!);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password_hash: _, ...userWithoutPassword } = user!;
    res.json({ user: userWithoutPassword, token });
  } catch (error: any) {
    console.error("Google Auth Error:", error);
    // verifyIdToken throws for expired/forged/wrong-audience tokens: that's a client error, not a 500.
    if (/token|audience|signature|expired|jwt/i.test(error?.message || '')) {
      return res.status(401).json({ error: "Google sign-in expired or was rejected. Please try again." });
    }
    res.status(500).json({ error: "Google authentication failed" });
  }
});

// POST /api/auth/verify-email — confirm the 6-digit code, then start a session
app.post('/api/auth/verify-email', async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    if (!email || !/^\d{6}$/.test(code)) return res.status(400).json({ error: "Enter the 6-digit code from your email." });

    // Without the session token from register/login, nothing is checked or counted.
    const entry = verificationCodes.get(email);
    if (!entry || !tokensMatch(req.body.verification_token, entry.sessionToken)) {
      return res.status(400).json({ error: "This verification session has expired. Log in again to get a new code." });
    }
    const existingLimits = verifyLimits.get(email); // read only: don't create entries on this path
    if (existingLimits && existingLimits.fails >= VERIFY_MAX_FAILS_PER_WINDOW) {
      return res.status(429).json({ error: `Too many incorrect codes. Try again in ${minutesUntilWindowEnds(existingLimits)} minute(s).` });
    }

    const user = await findUserByEmail(req.body.email, { role: true });
    if (!user || entry.expires < Date.now()) {
      return res.status(400).json({ error: "This code has expired. Request a new code." });
    }
    if (user.email_verified) {
      verificationCodes.delete(email);
      return res.status(400).json({ error: "This email is already verified. Please log in." });
    }
    if (entry.attempts >= VERIFY_MAX_ATTEMPTS) {
      // Kept (locked) rather than deleted, so the resend cooldown still applies.
      return res.status(429).json({ error: "Too many incorrect attempts for this code. Request a new code." });
    }
    if (!crypto.timingSafeEqual(hashCode(code), Buffer.from(entry.hash, 'hex'))) {
      const limits = verifyLimitsFor(email);
      entry.attempts += 1;
      limits.fails += 1;
      const left = Math.min(VERIFY_MAX_ATTEMPTS - entry.attempts, VERIFY_MAX_FAILS_PER_WINDOW - limits.fails);
      return res.status(400).json({ error: left > 0 ? `Incorrect code. ${left} attempt(s) left.` : "Too many incorrect attempts. Request a new code." });
    }

    verificationCodes.delete(email);
    verifyLimits.delete(email);
    if (user.status === 'suspended' || user.status === 'banned') {
      return res.status(403).json({ error: "Account suspended. Please contact support." });
    }
    // Changing email_verified_at also bumps the session version (see signSessionToken).
    const verified = await prisma.user.update({
      where: { user_id: user.user_id },
      data: { email_verified: true, email_verified_at: new Date(), last_login_at: new Date() },
      include: { role: true },
    });
    const token = signSessionToken(verified);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password_hash: _, ...userWithoutPassword } = verified;
    res.json({ token, user: userWithoutPassword });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/auth/resend-verification — needs the session token from register/login
app.post('/api/auth/resend-verification', async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    if (!email) return res.status(400).json({ error: "Email is required" });
    if (!canSendEmail()) return res.status(503).json({ error: EMAIL_UNAVAILABLE });
    const entry = verificationCodes.get(email);
    // Same answer whether or not the account exists, so this can't be used to probe emails.
    if (!entry || !tokensMatch(req.body.verification_token, entry.sessionToken)) {
      return res.status(400).json({ error: "This verification session has expired. Log in again to get a new code." });
    }
    const user = await findUserByEmail(req.body.email);
    if (!user || user.email_verified) {
      verificationCodes.delete(email);
      return res.status(400).json({ error: "This email is already verified, or the account no longer exists. Please log in." });
    }
    try {
      const { verificationToken, devCode, sendFailed } = await issueVerificationCode(user.email);
      if (sendFailed) return res.status(503).json({ error: "We couldn't send the code. Please try again in a moment." });
      res.json({ message: `A new code is on its way to ${user.email}.`, verification_token: verificationToken, ...(devCode && { dev_code: devCode }) });
    } catch (mailErr) {
      if (mailErr instanceof TooManyCodesError) return res.status(429).json({ error: mailErr.message });
      throw mailErr;
    }
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/auth/me — get profile
// POST /api/auth/logout-all — sign out every device (e.g. after resetting a password elsewhere).
// Changing email_verified_at, the session version, revokes every token; this device gets a new one.
app.post('/api/auth/logout-all', authenticateToken, async (req: any, res: any) => {
  try {
    if (req.user.impersonator) return res.status(403).json({ error: "Not available while impersonating." });
    const user = await prisma.user.update({ where: { user_id: req.user.id }, data: { email_verified_at: new Date() } });
    res.json({ success: true, token: signSessionToken(user) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

app.get('/api/auth/me', authenticateToken, async (req: any, res: any) => {
  try {
    const user = await prisma.user.findUnique({
      where: { user_id: req.user.id },
      include: { role: true }
    });
    if (!user) return res.status(404).json({ error: "User not found" });

    // Check if user is suspended or banned
    if (user.status === 'suspended' || user.status === 'banned') {
      return res.status(403).json({ error: "Account suspended. Please contact support." });
    }

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password_hash: _, ...userWithoutPassword } = user;
    res.json(userWithoutPassword);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// PUT /api/users/me — update profile (FR-AUTH-004)
app.put('/api/users/me', authenticateToken, async (req: any, res: any) => {
  try {
    const { full_name, phone_number, country_code, timezone, locale } = req.body;
    const updated = await prisma.user.update({
      where: { user_id: req.user.id },
      data: {
        ...(full_name !== undefined && { full_name }),
        ...(phone_number !== undefined && { phone_number }),
        ...(country_code !== undefined && { country_code }),
        ...(timezone !== undefined && { timezone }),
        ...(locale !== undefined && { locale }),
      }
    });
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password_hash: _, ...userWithoutPassword } = updated;
    res.json(userWithoutPassword);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE /api/users/me — GDPR soft-delete (FR-AUTH-004)
app.delete('/api/users/me', authenticateToken, async (req: any, res: any) => {
  try {
    await prisma.user.update({
      where: { user_id: req.user.id },
      data: {
        is_deleted: true,
        deleted_at: new Date(),
        status: 'deleted',
        email: `deleted_${Date.now()}_${req.user.email}`, // anonymize email
        full_name: '[Deleted User]',
        password_hash: null,
      }
    });
    res.json({ success: true, message: "Account deleted successfully." });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/users/me/export — GDPR data export (FR-AUTH-004)
app.get('/api/users/me/export', authenticateToken, async (req: any, res: any) => {
  try {
    const user = await prisma.user.findUnique({
      where: { user_id: req.user.id },
      include: {
        pdf_uploads: { where: { is_deleted: false } },
        generated_pdfs: { where: { is_deleted: false } },
        layout_presets: { where: { is_deleted: false } },
      }
    });
    if (!user) return res.status(404).json({ error: "User not found" });
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password_hash: _, ...safeUser } = user;
    res.json({
      exported_at: new Date().toISOString(),
      user: safeUser,
      uploads_count: user.pdf_uploads.length,
      generated_pdfs_count: user.generated_pdfs.length,
      custom_presets_count: user.layout_presets.length,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// PUT /api/users/me/password — change password
app.put('/api/users/me/password', authenticateToken, async (req: any, res: any) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password) {
      return res.status(400).json({ error: "Missing current_password or new_password" });
    }

    const pwCheck = validatePassword(new_password);
    if (!pwCheck.valid) return res.status(400).json({ error: pwCheck.message });

    const user = await prisma.user.findUnique({ where: { user_id: req.user.id } });
    if (!user || !user.password_hash) {
      return res.status(400).json({ error: "No password set (OAuth account)" });
    }

    const valid = await bcrypt.compare(current_password, user.password_hash);
    if (!valid) return res.status(400).json({ error: "Current password is incorrect" });

    const newHash = await bcrypt.hash(new_password, 12);
    // Bumping the session version signs out every other device; this session gets a fresh token.
    const updated = await prisma.user.update({
      where: { user_id: req.user.id },
      data: { password_hash: newHash, email_verified_at: new Date() }
    });
    res.json({ success: true, message: "Password updated successfully.", token: signSessionToken(updated) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/auth/forgot-password — FR-AUTH-003
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    if (!email) return res.status(400).json({ error: "Email is required" });
    if (!canSendEmail()) return res.status(503).json({ error: "Password reset by email is unavailable because this server can't send email." });
    // Checked before looking the user up, so the answer is the same for every email (no enumeration).
    const origin = appOrigin(req);
    if (!origin) {
      console.error('[CONFIG] APP_URL is not set: password reset emails are disabled in production.');
      return res.status(503).json({ error: "Password reset is temporarily unavailable. Please contact support." });
    }

    const user = await findUserByEmail(req.body.email);

    // Always return 200 to prevent email enumeration
    if (!user || !user.password_hash) {
      return res.json({ message: "If that email is registered, a reset link has been sent." });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expires = Date.now() + 60 * 60 * 1000; // 1 hour
    passwordResetTokens.set(token, { email: user.email, expires });

    // Reset tokens are never written to production logs: anyone with log access could take over accounts.
    // The link's origin comes from APP_URL, never from the request's Host header (reset poisoning).
    const resetLink = `${origin}/?reset_token=${token}`;
    try {
      await sendPasswordResetLink(user.email, resetLink, 60);
    } catch (mailErr) {
      console.error("[EMAIL] Failed to send password reset link:", mailErr);
    }

    res.json({
      message: "If that email is registered, a reset link has been sent.",
      // In dev mode, expose token for testing
      ...(emailIsSimulated() && { dev_reset_token: token })
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/auth/reset-password — FR-AUTH-003
app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { token, new_password } = req.body;
    if (!token || !new_password) {
      return res.status(400).json({ error: "Missing token or new_password" });
    }

    const pwCheck = validatePassword(new_password);
    if (!pwCheck.valid) return res.status(400).json({ error: pwCheck.message });

    const record = passwordResetTokens.get(token);
    if (!record) return res.status(400).json({ error: "Invalid or expired reset token" });
    if (record.expires < Date.now()) {
      passwordResetTokens.delete(token);
      return res.status(400).json({ error: "Reset token has expired. Request a new one." });
    }

    const user = await prisma.user.findUnique({ where: { email: record.email } });
    if (!user) return res.status(404).json({ error: "User not found" });

    const newHash = await bcrypt.hash(new_password, 12);
    // The emailed link proves the user owns the address (so the account counts as verified), and
    // bumping email_verified_at signs out every existing session (e.g. an attacker's).
    await prisma.user.update({
      where: { user_id: user.user_id },
      data: { password_hash: newHash, email_verified: true, email_verified_at: new Date() }
    });
    verificationCodes.delete(normalizeEmail(user.email));

    passwordResetTokens.delete(token);
    clearLoginAttempts(normalizeEmail(record.email)); // clear any lockout
    res.json({ success: true, message: "Password reset successfully. You can now log in." });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// ADMIN ROUTES
// ════════════════════════════════════════════════════════════════════════════

// GET /api/admin/users — list all users
app.get('/api/admin/users', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const users = await prisma.user.findMany({
      select: { 
        user_id: true, 
        email: true, 
        username: true, 
        full_name: true, 
        status: true, 
        created_at: true, 
        role: true, 
        subscription_id: true,
        credit_balance: true,
        _count: { select: { generated_pdfs: true, processing_jobs: true } }
      }
    });
    res.json(users);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/stats — aggregate stats
app.get('/api/admin/stats', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const totalUsers = await prisma.user.count();
    const totalJobs = await prisma.processingJob.count();
    const sumStats = await prisma.generatedPdf.aggregate({
      where: { is_deleted: false },
      _sum: { estimated_paper_saved: true }
    });
    res.json({
      total_users: totalUsers,
      total_jobs_processed: totalJobs,
      global_paper_sheets_saved: sumStats._sum.estimated_paper_saved || 0
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// PATCH /api/admin/users/:id/status — suspend or activate a user (FR-ADMIN-001)
app.patch('/api/admin/users/:id/status', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!['active', 'suspended', 'banned'].includes(status)) {
      return res.status(400).json({ error: "Invalid status. Must be 'active', 'suspended', or 'banned'." });
    }

    const user = await prisma.user.findUnique({ where: { user_id: id }, include: { role: true } });
    if (!user) return res.status(404).json({ error: "User not found" });

    // Prevent self-suspension
    if (user.user_id === req.user.id) {
      return res.status(400).json({ error: "Cannot change your own account status." });
    }

    const oldStatus = user.status;
    const updated = await prisma.user.update({
      where: { user_id: id },
      data: { status },
      select: { user_id: true, email: true, status: true, full_name: true, role: true }
    });

    // If suspending or banning, clear any active lockout
    if (status !== 'active') {
      clearLoginAttempts(user.email);
    }

    // Write audit log
    await writeAuditLog({
      user_id: req.user.id,
      action_type: `user_status_${status}`,
      action_category: 'user_management',
      table_name: 'User',
      record_id: id,
      old_values: { status: oldStatus },
      new_values: { status },
      severity: status === 'banned' ? 'critical' : 'warning',
      api_endpoint: `/api/admin/users/${id}/status`,
      http_method: 'PATCH',
      notes: `Admin changed user ${user.email} status from '${oldStatus}' to '${status}'`,
    });

    res.json({ success: true, user: updated });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});



// ════════════════════════════════════════════════════════════════════════════
// JOB PROCESSING ROUTES
// ════════════════════════════════════════════════════════════════════════════


// ════════════════════════════════════════════════════════════════════════════
// COMMERCE & CREDITS ROUTES
// ════════════════════════════════════════════════════════════════════════════

// GET /api/commerce/balance — get current credit balance
app.get('/api/commerce/balance', authenticateToken, async (req: any, res: any) => {
  try {
    const user = await prisma.user.findUnique({
      where: { user_id: req.user.id },
      select: { credit_balance: true }
    });
    if (!user) return res.status(404).json({ error: "User not found" });
    
    res.json({ credit_balance: user.credit_balance });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/commerce/buy-credits — mock endpoint for purchasing credits
app.post('/api/commerce/buy-credits', authenticateToken, async (req: any, res: any) => {
  try {
    const { amount } = req.body;
    
    if (typeof amount !== 'number' || amount <= 0) {
      return res.status(400).json({ error: "Valid amount is required" });
    }

    const updatedUser = await prisma.user.update({
      where: { user_id: req.user.id },
      data: { credit_balance: { increment: amount } },
      select: { credit_balance: true }
    });

    // Write audit log
    await writeAuditLog({
      user_id: req.user.id,
      action_type: 'buy_credits',
      action_category: 'commerce',
      table_name: 'User',
      record_id: req.user.id,
      new_values: { credit_purchased: amount, new_balance: updatedUser.credit_balance },
      severity: 'info',
      api_endpoint: `/api/commerce/buy-credits`,
      http_method: 'POST',
      notes: `User purchased ${amount} credits`,
    });

    res.json({ success: true, new_balance: updatedUser.credit_balance });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// PATCH /api/admin/users/:id/credits - Manually set user credits
app.patch('/api/admin/users/:id/credits', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { id } = req.params;
    const { new_balance } = req.body;
    
    if (typeof new_balance !== 'number' || new_balance < 0) {
      return res.status(400).json({ error: "Invalid credit balance provided" });
    }

    const updatedUser = await prisma.user.update({
      where: { user_id: id },
      data: { credit_balance: new_balance }
    });

    await writeAuditLog({
      user_id: req.user.id,
      action_type: 'UPDATE',
      action_category: 'USER_MANAGEMENT',
      table_name: 'User',
      record_id: id,
      new_values: { credit_balance: new_balance },
      severity: 'info'
    });

    res.json({ success: true, new_balance: updatedUser.credit_balance, user: updatedUser });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/admin/users/:id/reset-plan - Reset user credits to plan defaults
app.post('/api/admin/users/:id/reset-plan', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { id } = req.params;
    const user = await prisma.user.findUnique({ where: { user_id: id } });
    if (!user) return res.status(404).json({ error: "User not found" });

    // The plan's own weekly allowance (the Free plan's too, as the admin configured it).
    const plan = await findPlanForSubscription(user.subscription_id);
    const newCredits = plan ? plan.weekly_credits : 50;

    const updated = await prisma.user.update({
      where: { user_id: id },
      data: { credit_balance: newCredits }
    });

    await writeAuditLog({
      user_id: req.user.id, action_type: 'UPDATE', action_category: 'USER_MANAGEMENT', table_name: 'User',
      record_id: id, new_values: { credit_balance: newCredits }, severity: 'info'
    });

    res.json({ success: true, new_balance: newCredits, user: updated });
  } catch (err: any) {
    console.error("Plan reset error:", err);
    res.status(500).json({ error: "Internal server error resetting plan credits" });
  }
});

// PATCH /api/admin/users/:id/role — promote or demote a user's role
app.patch('/api/admin/users/:id/role', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { id } = req.params;
    const { role_slug } = req.body;

    if (!role_slug) return res.status(400).json({ error: "role_slug is required" });

    // Validate allowed role slugs
    const allowedSlugs = ['student', 'educator', 'admin', 'superadmin'];
    if (!allowedSlugs.includes(role_slug)) {
      return res.status(400).json({ error: `Invalid role_slug. Must be one of: ${allowedSlugs.join(', ')}` });
    }

    // Prevent self-demotion
    if (id === req.user.id) {
      return res.status(400).json({ error: "Cannot change your own role." });
    }

    const targetUser = await prisma.user.findUnique({
      where: { user_id: id },
      include: { role: true }
    });
    if (!targetUser) return res.status(404).json({ error: "User not found" });

    const newRole = await prisma.role.findFirst({ where: { role_slug } });
    if (!newRole) return res.status(404).json({ error: `Role '${role_slug}' not found in database. Ensure seed has been run.` });

    const oldRoleSlug = targetUser.role?.role_slug || 'none';
    const updated = await prisma.user.update({
      where: { user_id: id },
      data: { role_id: newRole.role_id },
      select: { user_id: true, email: true, full_name: true, role: true, status: true }
    });

    // Write audit log
    await writeAuditLog({
      user_id: req.user.id,
      action_type: 'user_role_change',
      action_category: 'user_management',
      table_name: 'User',
      record_id: id,
      old_values: { role_slug: oldRoleSlug },
      new_values: { role_slug },
      severity: role_slug === 'admin' || role_slug === 'superadmin' ? 'critical' : 'warning',
      api_endpoint: `/api/admin/users/${id}/role`,
      http_method: 'PATCH',
      notes: `Admin promoted/demoted ${targetUser.email} from '${oldRoleSlug}' to '${role_slug}'`,
    });

    res.json({ success: true, user: updated });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/users/:id — get a specific user's full profile
app.get('/api/admin/users/:id', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { id } = req.params;
    const user = await prisma.user.findUnique({
      where: { user_id: id },
      select: {
        user_id: true, email: true, username: true, full_name: true,
        avatar_url: true, status: true, auth_provider: true,
        email_verified: true, created_at: true, last_login_at: true,
        failed_login_attempts: true, locked_until: true,
        subscription_id: true, is_deleted: true, deleted_at: true,
        role: true,
        _count: { select: { pdf_uploads: true, generated_pdfs: true, processing_jobs: true } }
      }
    });
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json(user);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/audit-logs — paginated audit log viewer
app.get('/api/admin/audit-logs', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string) || 50);
    const skip = (page - 1) * limit;
    const action_category = req.query.action_category as string | undefined;
    const severity = req.query.severity as string | undefined;

    const where: any = {};
    if (action_category) where.action_category = action_category;
    if (severity) where.severity = severity;

    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip,
        take: limit,
        include: {
          user: { select: { email: true, full_name: true, role: true } }
        }
      }),
      prisma.auditLog.count({ where })
    ]);

    res.json({
      logs,
      pagination: { page, limit, total, total_pages: Math.ceil(total / limit) }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// PATCH /api/admin/users/:id/subscription — override a user's subscription plan
app.patch('/api/admin/users/:id/subscription', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { id } = req.params;
    const { subscription_id } = req.body;
    if (!subscription_id) return res.status(400).json({ error: "subscription_id is required" });

    const user = await prisma.user.findUnique({ where: { user_id: id } });
    if (!user) return res.status(404).json({ error: "User not found" });

    // Only real plans: an unknown id would leave the user on a plan nothing can resolve.
    // Inactive plans are allowed here on purpose (an admin may keep someone on a retired plan).
    const sid = String(subscription_id).trim();
    const plan = await prisma.subscriptionPlan.findFirst({
      where: { OR: [{ plan_slug: sid.replace(/^plan-/, '') }, { plan_id: sid }] },
    });
    if (!plan) return res.status(400).json({ error: `There is no plan "${sid}".` });

    const oldSubscription = user.subscription_id;
    const currentPlan = await findPlanForSubscription(oldSubscription);
    if (currentPlan?.plan_id === plan.plan_id) {
      // Same plan: don't grant its credits a second time.
      return res.json({ success: true, unchanged: true, user: { user_id: user.user_id, subscription_id: oldSubscription, credit_balance: user.credit_balance } });
    }
    const addedCredits = plan.plan_slug === 'free' ? 0 : plan.weekly_credits;

    const updated = await prisma.user.update({
      where: { user_id: id },
      data: { 
        subscription_id: plan.plan_slug, // always the slug, whatever form the client sent
        credit_balance: { increment: addedCredits }
      },
      select: { user_id: true, email: true, full_name: true, subscription_id: true, credit_balance: true }
    });

    await writeAuditLog({
      user_id: req.user.id,
      action_type: 'user_subscription_change',
      action_category: 'commerce',
      table_name: 'User',
      record_id: id,
      old_values: { subscription_id: oldSubscription },
      new_values: { subscription_id },
      severity: 'info',
      api_endpoint: `/api/admin/users/${id}/subscription`,
      http_method: 'PATCH',
      notes: `Admin changed subscription for ${user.email} from '${oldSubscription}' to '${subscription_id}'`,
    });

    res.json({ success: true, user: updated });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// PATCH /api/admin/users/:id/send-coupon — send a coupon voucher to a user
app.patch('/api/admin/users/:id/send-coupon', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { id } = req.params;
    const { coupon_code, is_custom, discount_type, discount_value, free_credits, description } = req.body;

    const user = await prisma.user.findUnique({ where: { user_id: id } });
    if (!user) return res.status(404).json({ error: "User not found" });


    let newCoupon;
    if (is_custom) {
      // Same rules as any voucher (no negative credits, percent 1-100, at least one benefit).
      const check = validateCouponInput({
        code: 'PERSONAL', discount_type: discount_type || 'none', discount_value: discount_value ?? 0,
        free_credits: free_credits ?? 0, description: description ?? null,
      }, null);
      if (check.errors) return res.status(400).json({ error: check.errors.join(' '), errors: check.errors });
      const firstName = (user.full_name || 'GIFT').split(' ')[0].toUpperCase().replace(/[^A-Z0-9]/g, '');
      const creditsStr = free_credits ? free_credits.toString() : (discount_value ? `${discount_value}OFF` : 'VIP');
      let baseCode = `${firstName}${creditsStr}`;
      
      let uniqueCode = baseCode;
      let counter = 1;
      while (await prisma.coupon.findUnique({ where: { code: uniqueCode } })) {
        uniqueCode = `${baseCode}V${counter}`;
        counter++;
      }

      newCoupon = await prisma.coupon.create({
        data: {
          code: uniqueCode,
          discount_type: check.data.discount_type,
          discount_value: check.data.discount_value,
          free_credits: check.data.free_credits,
          description: check.data.description || `Custom Admin Voucher`,
          usage_limit: 1,
          assigned_user_id: user.user_id,
          is_active: true
        }
      });
    } else {
      if (!coupon_code) return res.status(400).json({ error: "coupon_code is required" });
      const coupon = await findCoupon(coupon_code);
      if (!coupon) return res.status(404).json({ error: "Coupon not found" });

      const uniqueSuffix = Math.random().toString(36).substring(2, 8).toUpperCase();
      const uniqueCode = `${coupon.code}-${uniqueSuffix}`;

      newCoupon = await prisma.coupon.create({
        data: {
          code: uniqueCode,
          discount_type: coupon.discount_type,
          discount_value: coupon.discount_value,
          free_credits: coupon.free_credits,
          description: `Gift: ${coupon.description || 'Admin Voucher'}`,
          usage_limit: 1,
          assigned_user_id: user.user_id,
          is_active: true
        }
      });
    }

    // Create a notification so the user sees the coupon in their inbox
    await prisma.notification.create({
      data: {
        user_id: id,
        title: "🎟️ You received a new personal printing voucher!",
        message: `Admin sent you the voucher code: **${newCoupon.code}**. This code is strictly for your account and can be used once. Apply it at the Cost Estimator checkout.`,
        coupon_code: newCoupon.code,
      }
    });

    await writeAuditLog({
      user_id: req.user.id,
      action_type: 'user_send_coupon',
      action_category: 'commerce',
      table_name: 'User',
      record_id: id,
      new_values: { coupon_code: newCoupon.code },
      severity: 'info',
      api_endpoint: `/api/admin/users/${id}/send-coupon`,
      http_method: 'PATCH',
      notes: `Admin generated and sent unique coupon '${newCoupon.code}' to ${user.email}`,
    });

    res.json({ success: true, message: `Unique coupon ${newCoupon.code} sent to ${user.email}` });
  } catch (error: any) {
    console.error(error);
    res.status(500).json({ error: error.message || "Server error" });
  }
});


// POST /api/admin/users/:id/impersonate — generate a JWT for another user
app.post('/api/admin/users/:id/impersonate', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { id } = req.params;
    
    // Admin cannot impersonate another admin/superadmin unless they are superadmin
    const targetUser = await prisma.user.findUnique({ where: { user_id: id }, include: { role: true } });
    if (!targetUser) return res.status(404).json({ error: "User not found" });

    if (targetUser.role?.role_slug === 'superadmin' && req.fullUser?.role?.role_slug !== 'superadmin') {
      return res.status(403).json({ error: "Cannot impersonate a superadmin." });
    }

    const token = signSessionToken(targetUser, { impersonator: req.user.id }, '1h');
    
    await writeAuditLog({
      user_id: req.user.id,
      action_type: 'user_impersonate',
      action_category: 'authentication',
      table_name: 'User',
      record_id: targetUser.user_id,
      severity: 'warning',
      api_endpoint: `/api/admin/users/${id}/impersonate`,
      http_method: 'POST',
      notes: `Admin impersonated user ${targetUser.email}`,
    });

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password_hash: _, ...userWithoutPassword } = targetUser;
    res.json({ success: true, token, user: userWithoutPassword });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/jobs — view global jobs
app.get('/api/admin/jobs', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string) || 50);
    const skip = (page - 1) * limit;

    const [jobs, total] = await Promise.all([
      prisma.processingJob.findMany({
        orderBy: { created_at: 'desc' },
        skip,
        take: limit,
        include: {
          user: { select: { email: true, full_name: true } },
          preset: { select: { preset_name: true } }
        }
      }),
      prisma.processingJob.count()
    ]);

    res.json({
      jobs,
      pagination: { page, limit, total, total_pages: Math.ceil(total / limit) }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/admin/jobs/:job_id/force-cancel — cancel a stuck job
app.post('/api/admin/jobs/:job_id/force-cancel', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { job_id } = req.params;
    const job = await prisma.processingJob.findUnique({ where: { job_id } });
    if (!job) return res.status(404).json({ error: "Job not found" });

    if (['completed', 'cancelled', 'failed'].includes(job.job_status)) {
      return res.status(400).json({ error: `Job is already ${job.job_status}` });
    }

    const updated = await prisma.processingJob.update({
      where: { job_id },
      data: {
        job_status: 'cancelled',
        error_message: 'Forcefully cancelled by system administrator',
        completed_at: new Date()
      }
    });

    await writeAuditLog({
      user_id: req.user.id,
      action_type: 'job_force_cancel',
      action_category: 'system',
      table_name: 'ProcessingJob',
      record_id: job_id,
      severity: 'warning',
      api_endpoint: `/api/admin/jobs/${job_id}/force-cancel`,
      http_method: 'POST',
      notes: `Admin force cancelled job ${job_id}`,
    });

    res.json({ success: true, job: updated });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/system/health — deep system health check
app.get('/api/admin/system/health', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const start = Date.now();
    await prisma.$queryRaw`SELECT 1`; // Test DB connection
    const dbLatency = Date.now() - start;

    const memory = process.memoryUsage();

    res.json({
      status: "healthy",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      database: {
        status: "connected",
        latency_ms: dbLatency
      },
      memory: {
        rss_mb: Math.round(memory.rss / 1024 / 1024),
        heap_total_mb: Math.round(memory.heapTotal / 1024 / 1024),
        heap_used_mb: Math.round(memory.heapUsed / 1024 / 1024)
      }
    });
  } catch (error) {
    console.error("Health check failed:", error);
    res.status(503).json({
      status: "unhealthy",
      timestamp: new Date().toISOString(),
      error: error instanceof Error ? error.message : "Unknown error"
    });
  }
});


// ════════════════════════════════════════════════════════════════════════════
// LAYOUT PRESETS
// ════════════════════════════════════════════════════════════════════════════

// Free plan preset limit
const FREE_PLAN_PRESET_LIMIT = 3;

app.get('/api/presets', authenticateToken, async (req: any, res: any) => {
  try {
    const presets = await prisma.layoutPreset.findMany({
      where: {
        is_active: true,
        is_deleted: false,
        OR: [
          { preset_type: 'system' },
          { preset_type: 'shared' },
          { created_by: req.user.id }
        ]
      }
    });
    res.json(presets);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

app.post('/api/presets', authenticateToken, async (req: any, res: any) => {
  try {
    const { preset_name, preset_slug, pages_per_sheet, description } = req.body;
    if (!preset_name || !preset_slug || !pages_per_sheet) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    // Enforce free-plan preset limit (FR-PRESET-002)
    const existingCount = await prisma.layoutPreset.count({
      where: {
        created_by: req.user.id,
        preset_type: 'user_custom',
        is_deleted: false,
        is_active: true,
      }
    });

    // Get user subscription to check plan
    const user = await prisma.user.findUnique({ where: { user_id: req.user.id } });
    // Unlimited presets come with the plan's "Custom Presets" feature, as the admin set it.
    const plan = await findPlanForSubscription(user?.subscription_id);
    const unlimitedPresets = !!plan?.allows_custom_presets;

    if (!unlimitedPresets && existingCount >= FREE_PLAN_PRESET_LIMIT) {
      return res.status(403).json({
        error: `Your plan allows up to ${FREE_PLAN_PRESET_LIMIT} custom presets. Upgrade to a plan with Custom Presets for unlimited presets.`
      });
    }

    const preset = await prisma.layoutPreset.create({
      data: {
        preset_name,
        preset_slug,
        pages_per_sheet,
        description,
        preset_type: 'user_custom',
        created_by: req.user.id
      }
    });
    res.status(201).json(preset);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

app.get('/api/presets/count', authenticateToken, async (req: any, res: any) => {
  try {
    const count = await prisma.layoutPreset.count({
      where: { created_by: req.user.id, preset_type: 'user_custom', is_deleted: false }
    });
    res.json({ count, limit: FREE_PLAN_PRESET_LIMIT });
  } catch (error) {
    res.status(500).json({ error: "Server error" });
  }
});

app.get('/api/presets/:preset_id', authenticateToken, async (req: any, res: any) => {
  try {
    const preset = await prisma.layoutPreset.findUnique({
      where: { preset_id: req.params.preset_id }
    });
    if (!preset) return res.status(404).json({ error: "Preset not found" });
    if (preset.preset_type === 'user_custom' && preset.created_by !== req.user.id) {
      return res.status(403).json({ error: "Access denied" });
    }
    res.json(preset);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

app.put('/api/presets/:preset_id', authenticateToken, async (req: any, res: any) => {
  try {
    const preset_id = req.params.preset_id;
    const existing = await prisma.layoutPreset.findUnique({ where: { preset_id } });
    if (!existing) return res.status(404).json({ error: "Preset not found" });
    if (existing.preset_type === 'system' || existing.created_by !== req.user.id) {
      return res.status(403).json({ error: "Cannot modify this preset" });
    }
    const updated = await prisma.layoutPreset.update({ where: { preset_id }, data: req.body });
    res.json(updated);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

app.delete('/api/presets/:preset_id', authenticateToken, async (req: any, res: any) => {
  try {
    const preset_id = req.params.preset_id;
    const existing = await prisma.layoutPreset.findUnique({ where: { preset_id } });
    if (!existing) return res.status(404).json({ error: "Preset not found" });
    if (existing.preset_type === 'system' || existing.created_by !== req.user.id) {
      return res.status(403).json({ error: "Cannot delete this preset" });
    }
    await prisma.layoutPreset.update({
      where: { preset_id },
      data: { is_deleted: true, is_active: false }
    });
    res.sendStatus(204);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// PDF UPLOADS
// ════════════════════════════════════════════════════════════════════════════

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25MB — FR-UPLOAD-001

app.get('/api/uploads', authenticateToken, async (req: any, res: any) => {
  try {
    const uploads = await prisma.pdfUpload.findMany({
      where: { user_id: req.user.id, is_deleted: false },
      orderBy: { created_at: 'desc' },
      take: 10, // last 10 uploads
    });
    res.json(uploads);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

app.post('/api/uploads/initiate', authenticateToken, async (req: any, res: any) => {
  try {
    const { filename, file_size, mime_type, checksum_sha256 } = req.body;
    if (!filename || !file_size) return res.status(400).json({ error: "Missing filename or file_size" });

    const user = await prisma.user.findUnique({ where: { user_id: req.user.id } });
    let maxSizeBytes = 10 * 1024 * 1024; // Default to 10MB (Free Tier)
    if (user?.subscription_id && user.subscription_id !== 'free' && user.subscription_id !== 'plan-free') {
      const plan = await prisma.subscriptionPlan.findUnique({ where: { plan_slug: user.subscription_id } });
      if (plan && plan.max_file_size_mb) {
        maxSizeBytes = plan.max_file_size_mb * 1024 * 1024;
      }
    }

    if (file_size > maxSizeBytes) {
      return res.status(413).json({
        error: `File too large. Your plan's maximum allowed size is ${maxSizeBytes / 1024 / 1024}MB. Your file is ${(file_size / 1024 / 1024).toFixed(1)}MB.`
      });
    }

    // MIME type check
    if (mime_type && mime_type !== 'application/pdf') {
      return res.status(400).json({ error: "Only PDF files are allowed." });
    }

    const storage_path = `uploads/${req.user.id}/${Date.now()}_${filename}`;

    const upload = await prisma.pdfUpload.create({
      data: {
        user_id: req.user.id,
        original_filename: filename,
        stored_filename: filename,
        storage_path,
        storage_provider: 's3',
        file_size_bytes: file_size,
        file_hash_sha256: checksum_sha256 || 'pending',
        mime_type: mime_type || 'application/pdf',
        upload_status: 'pending'
      }
    });

    res.json({
      upload_id: upload.upload_id,
      upload_url: `https://mock-s3-bucket.s3.amazonaws.com/${storage_path}?signature=mock`,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString()
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

app.get('/api/uploads/:upload_id', authenticateToken, async (req: any, res: any) => {
  try {
    const upload = await prisma.pdfUpload.findUnique({
      where: { upload_id: req.params.upload_id },
      include: { metadata: true }
    });
    if (!upload) return res.status(404).json({ error: "Upload not found" });
    if (upload.user_id !== req.user.id) return res.status(403).json({ error: "Access denied" });
    res.json(upload);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

app.post('/api/convert', authenticateToken, upload.single('file'), async (req: any, res: any) => {
  try {
    if (!cloudConvert) {
      return res.status(500).json({ error: "CloudConvert API key is not configured on the server." });
    }
    
    const user = await prisma.user.findUnique({ where: { user_id: req.user.id } });
    if (user?.subscription_id !== 'elite' && user?.subscription_id !== 'plan-elite') {
      return res.status(403).json({ error: "Document conversion is an exclusive feature of the Revision Elite plan. Please upgrade to use this feature." });
    }

    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded." });
    }

    const file = req.file;
    const fileName = file.originalname;

    // Create job
    let job = await cloudConvert.jobs.create({
      tasks: {
        'upload-my-file': {
          operation: 'import/upload'
        },
        'convert-my-file': {
          operation: 'convert',
          input: 'upload-my-file',
          output_format: 'pdf',
          engine: 'office'
        },
        'export-my-file': {
          operation: 'export/url',
          input: 'convert-my-file'
        }
      }
    });

    // Upload file
    const uploadTask = job.tasks.filter((t: any) => t.name === 'upload-my-file')[0];
    await cloudConvert.tasks.upload(uploadTask, file.buffer, fileName);

    // Wait for job
    job = await cloudConvert.jobs.wait(job.id);
    
    // Check if successful
    const exportTask = job.tasks.filter((t: any) => t.name === 'export-my-file')[0];
    if (exportTask.status !== 'finished' || !exportTask.result || !exportTask.result.files) {
      return res.status(500).json({ error: "Conversion failed." });
    }

    const pdfFile = exportTask.result.files[0];
    
    // Fetch the PDF from the URL
    const pdfResponse = await fetch(pdfFile.url);
    const pdfBuffer = await pdfResponse.arrayBuffer();

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="' + fileName.replace(/\.[^/.]+$/, "") + '.pdf"'
    });
    res.send(Buffer.from(pdfBuffer));
    
  } catch (err: any) {
    console.error("CloudConvert Error:", err);
    res.status(500).json({ error: err.message || "Failed to convert document." });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// JOB LIMITS AND TRACKING
// ════════════════════════════════════════════════════════════════════════════

function calculateJobCost(pageCount: number, isAiRequested: boolean, isUnwatermarked: boolean): number {
  return Math.ceil(pageCount / 10) + (isAiRequested ? 5 : 0) + (isUnwatermarked ? 2 : 0);
}

app.post('/api/jobs/track', authenticateToken, async (req: any, res: any) => {
  try {
    const { pages_processed, is_ai_requested, is_unwatermarked, preset, sheets_saved } = req.body;

    if (typeof pages_processed !== 'number') {
      return res.status(400).json({ error: "pages_processed is required and must be a number" });
    }

    const user = await prisma.user.findUnique({ 
      where: { user_id: req.user.id }
    });

    if (!user) return res.status(404).json({ error: "User not found" });

    // The user's plan, however subscription_id refers to it (slug, uuid or "plan-<slug>").
    const activePlan = await findPlanForSubscription(user.subscription_id);
    const backendLimit = activePlan ? activePlan.max_pages_per_file : 40; // no plans seeded at all: Free's default

    // 0 means unlimited
    if (backendLimit > 0 && pages_processed > backendLimit) {
      return res.status(403).json({
        error: `Limit Exceeded. Your plan allows ${backendLimit} pages, but you requested ${pages_processed}.`
      });
    }

    // Cost Deduction Logic (1 page = 1 credit, +50 unwatermarked, +100 AI)
    let cost = pages_processed;
    if (is_unwatermarked) cost += 50;
    if (is_ai_requested) cost += 100;
    
    if (user.credit_balance < cost) {
      return res.status(402).json({
        error: `Insufficient Credits. This job costs ${cost} credits, but you only have ${user.credit_balance} remaining.`
      });
    }

    // Deduct credits
    const updatedUser = await prisma.user.update({
      where: { user_id: user.user_id },
      data: { credit_balance: { decrement: cost } }
    });

    // Create a mock upload and generated pdf record to track environmental metrics
    const dummyUpload = await prisma.pdfUpload.create({
      data: {
        user_id: user.user_id,
        original_filename: "Imposed_Document",
        stored_filename: "local_compile",
        storage_path: "local",
        storage_provider: "client",
        file_hash_sha256: `client_side_hash_${Date.now()}`,
        upload_status: "completed"
      }
    });

    const generatedPdf = await prisma.generatedPdf.create({
      data: {
        upload_id: dummyUpload.upload_id,
        user_id: user.user_id,
        output_filename: "Imposed_Document.pdf",
        storage_path: "local",
        storage_provider: "client",
        total_pages_original: pages_processed,
        estimated_paper_saved: typeof sheets_saved === 'number' ? sheets_saved : 0,
      }
    });

    res.json({
      success: true,
      cost,
      remaining_credits: updatedUser.credit_balance,
      job: {
        id: generatedPdf.generated_pdf_id,
        user_id: user.user_id,
        pages_processed,
        preset,
        created_at: new Date().toISOString()
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// COMMERCE & SUBSCRIPTIONS
// ════════════════════════════════════════════════════════════════════════════

app.post('/api/commerce/buy-credits', authenticateToken, async (req: any, res: any) => {
  try {
    return res.status(501).json({ error: "Online payments are currently disabled. Please contact your administrator." });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

app.get('/api/subscriptions/plans', async (req: any, res: any) => {
  try {
    // Inactive plans are included (flagged is_active: false): users already on one still need its
    // limits, and admins need to see it to reactivate it. Only active plans can be chosen.
    const plans = await prisma.subscriptionPlan.findMany({
      orderBy: [{ sort_order: 'asc' }, { price_monthly: 'asc' }, { plan_name: 'asc' }]
    });
    res.json(plans);
  } catch (error) {
    console.error("Error fetching plans:", error);
    res.status(500).json({ error: "Failed to fetch plans" });
  }
});

app.post('/api/subscriptions/select', authenticateToken, async (req: any, res: any) => {
  try {
    const { plan_id, coupon_code } = req.body;
    if (!plan_id) return res.status(400).json({ error: "plan_id is required" });

    // The client sends the plan slug; accept the uuid too for older clients.
    const plan = await prisma.subscriptionPlan.findFirst({ where: { OR: [{ plan_slug: plan_id }, { plan_id }] } });
    if (!plan || !plan.is_active) {
      return res.status(404).json({ error: "Subscription plan not found or inactive" });
    }

    const user = await prisma.user.findUnique({ where: { user_id: req.user.id }, include: { role: true } });
    if (!user) return res.status(404).json({ error: "User not found" });

    const isAdmin = user.role?.role_slug === 'admin' || user.role?.role_slug === 'superadmin';
    if (!isAdmin && !isFreeSubscription(user.subscription_id)) {
      return res.status(403).json({ error: "Your plan is managed by an administrator. Please contact support to change it." });
    }

    if (plan.price_monthly > 0 && !coupon_code) {
      return res.status(402).json({ error: "Payment required. Stripe integration is pending. Please use a voucher code." });
    }

    // Until real payments exist, a paid plan can only be unlocked by a voucher that brings its price to 0.
    // (Credits-only or partial-discount vouchers used to unlock any paid plan.)
    if (plan.price_monthly > 0 && coupon_code) {
      const c = await findCoupon(coupon_code);
      const priceAfter = !c ? plan.price_monthly
        : c.discount_type === 'free' ? 0
        : c.discount_type === 'percent' ? plan.price_monthly * (1 - Math.min(100, Math.max(0, c.discount_value)) / 100)
        : c.discount_type === 'fixed' ? Math.max(0, plan.price_monthly - Math.max(0, c.discount_value))
        : plan.price_monthly;
      if (c && priceAfter > 0) {
        return res.status(402).json({ error: "This voucher doesn't fully cover this plan, and online payment isn't available yet." });
      }
    }

    let discountApplied = false;
    // every other lookup uses the slug
    const setPlan = (client: any) => client.user.update({ where: { user_id: req.user.id }, data: { subscription_id: plan.plan_slug } });
    let updatedUser: any;

    if (coupon_code) {
      const coupon = await findCoupon(coupon_code);
      if (!couponUsable(coupon)) {
        return res.status(404).json({ error: "Invalid or expired coupon code" });
      }
      if (coupon.assigned_user_id && coupon.assigned_user_id !== req.user.id) {
        return res.status(403).json({ error: "Forbidden: This voucher belongs to a different user" });
      }
      // The voucher is used up and the plan changed together, or neither happens.
      updatedUser = await consumeCoupon(coupon, req.user.id, setPlan);
      discountApplied = true;
    } else {
      updatedUser = await setPlan(prisma);
    }

    await writeAuditLog({
      user_id: req.user.id,
      action_type: 'subscription_upgrade',
      action_category: 'commerce',
      table_name: 'User',
      record_id: req.user.id,
      new_values: { subscription_id: plan.plan_slug, coupon_used: coupon_code || null },
      severity: 'info',
      api_endpoint: '/api/subscriptions/select',
      http_method: 'POST',
      notes: `User upgraded to plan '${plan.plan_name}'${discountApplied ? ` using coupon '${coupon_code}'` : ''}`,
    });

    res.json({ success: true, user: updatedUser });
  } catch (error: any) {
    if (error instanceof CouponError) return res.status(error.status).json({ error: error.message });
    console.error("Error selecting plan:", error);
    res.status(500).json({ error: "Failed to select plan" });
  }
});

// ── Admin plan management with validation ──────────────────────────────────
// Plans used to be written straight from req.body: any field, any value. Every change is now
// checked field by field and against business rules on the resulting plan, then audited.

const PLAN_TIERS = ['free', 'pro', 'enterprise'];
const PLATFORM_CURRENCY = 'INR';
const MAX_MONEY = 1_000_000;

type PlanFieldRule = (v: any) => { value?: any; error?: string };
const str = (min: number, max: number, label: string): PlanFieldRule => v => {
  if (typeof v !== 'string') return { error: `${label} must be text.` };
  const t = v.trim();
  if (t.length < min || t.length > max) return { error: `${label} must be ${min}-${max} characters.` };
  return { value: t };
};
const num = (min: number, max: number, label: string, decimals = 2): PlanFieldRule => v => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) return { error: `${label} must be a number.` };
  if (n < min || n > max) return { error: `${label} must be between ${min} and ${max}.` };
  const f = 10 ** decimals;
  return { value: Math.round(n * f) / f };
};
const int = (min: number, max: number, label: string): PlanFieldRule => v => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n)) return { error: `${label} must be a whole number.` };
  if (n < min || n > max) return { error: `${label} must be between ${min} and ${max}.` };
  return { value: n };
};
const bool = (label: string): PlanFieldRule => v => (typeof v === 'boolean' ? { value: v } : { error: `${label} must be true or false.` });

const PLAN_FIELD_RULES: Record<string, PlanFieldRule> = {
  plan_name: str(2, 60, 'Plan name'),
  description: v => (v === null || v === '' ? { value: null } : str(1, 500, 'Description')(v)),
  plan_tier: v => (PLAN_TIERS.includes(v) ? { value: v } : { error: `Tier must be one of: ${PLAN_TIERS.join(', ')}.` }),
  price_monthly: num(0, MAX_MONEY, 'Monthly price'),
  price_annual: num(0, MAX_MONEY * 12, 'Annual price'),
  // Every price in the app is shown and compared in rupees; a plan in another currency would be mispriced.
  currency_code: v => (v === PLATFORM_CURRENCY ? { value: v } : { error: `Plan prices are in ${PLATFORM_CURRENCY}; currency must be "${PLATFORM_CURRENCY}".` }),
  max_uploads_per_month: int(0, 1_000_000, 'Uploads per month'),
  max_file_size_mb: int(1, 2048, 'Max file size (MB)'),
  max_pages_per_file: int(0, 100_000, 'Max pages per file'),
  storage_limit_gb: num(0, 10_000, 'Storage limit (GB)'),
  max_generated_pdfs_stored: int(0, 1_000_000, 'Stored PDFs'),
  max_batch_size: int(1, 1000, 'Batch size'),
  allows_watermark_removal: bool('Watermark removal'),
  allows_custom_presets: bool('Custom presets'),
  allows_api_access: bool('API access'),
  allows_priority_processing: bool('Priority processing'),
  allows_batch_processing: bool('Batch processing'),
  allows_advanced_compression: bool('Advanced compression'),
  allows_analytics_export: bool('Analytics export'),
  support_level: str(2, 30, 'Support level'),
  is_active: bool('Active'),
  sort_order: int(-1000, 1000, 'Sort order'),
  cost_multiplier: num(0.1, 1, 'Cost multiplier'),
  weekly_credits: int(0, 1_000_000, 'Weekly credits'),
  credit_rollover_limit: int(0, 1_000_000, 'Credit rollover limit'),
};

/** Validate a create/update body. Returns clean prisma data or a list of problems. */
function validatePlanInput(body: any, existing: any | null): { data?: any; errors?: string[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { errors: ['Invalid request body.'] };
  const errors: string[] = [];
  const data: any = {};

  for (const [key, raw] of Object.entries(body)) {
    if (key === 'plan_slug') {
      if (existing) {
        if (raw !== existing.plan_slug) errors.push("A plan's slug can't be changed: users' subscriptions refer to it.");
        continue;
      }
      if (typeof raw !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(raw) || raw.length < 2 || raw.length > 40) {
        errors.push('Slug must be 2-40 lower-case letters, numbers and hyphens (e.g. "pro-plus").');
      } else data.plan_slug = raw;
      continue;
    }
    if (key === 'features' || key === 'features_json') {
      let list: any = raw;
      if (key === 'features_json' && typeof raw === 'string') {
        try { list = JSON.parse(raw); } catch { list = null; }
      }
      if (!Array.isArray(list) || list.length > 20 || list.some(f => typeof f !== 'string' || !f.trim() || f.length > 100)) {
        errors.push('Features must be a list of up to 20 short texts (100 characters each).');
      } else data.features_json = JSON.stringify(list.map((f: string) => f.trim()));
      continue;
    }
    const rule = PLAN_FIELD_RULES[key];
    if (!rule) { errors.push(`Unknown or read-only field "${key}".`); continue; }
    const { value, error } = rule(raw);
    if (error) errors.push(error); else data[key] = value;
  }

  if (!existing) {
    if (data.currency_code === undefined) data.currency_code = PLATFORM_CURRENCY;
    if (data.plan_name === undefined) errors.push('Plan name is required.');
    if (data.plan_slug === undefined && !errors.some(e => e.startsWith('Slug'))) errors.push('Slug is required.');
    if (data.plan_tier === undefined) errors.push('Tier is required.');
  }
  if (errors.length) return { errors };

  // Business rules, checked on the plan as it would be after this change.
  const merged = { price_monthly: 0, price_annual: 0, is_active: true, ...(existing || {}), ...data };
  if (merged.plan_slug === 'free') {
    if (merged.price_monthly !== 0) errors.push('The Free plan must stay free (price 0).');
    if (merged.plan_tier !== 'free') errors.push("The Free plan's tier must stay \"free\".");
    if (merged.is_active === false) errors.push("The Free plan can't be deactivated: it is every user's fallback plan.");
  }
  if (merged.plan_tier !== 'free' && merged.price_monthly <= 0) {
    errors.push('A paid tier needs a monthly price above 0; otherwise any user could switch to it for free.');
  }
  if (merged.plan_tier === 'free' && merged.price_monthly > 0) {
    errors.push('A plan with a price must use the "pro" or "enterprise" tier.');
  }
  if (merged.price_annual > 0 && merged.price_annual > merged.price_monthly * 12) {
    errors.push('The annual price must not be more than 12 times the monthly price.');
  }
  return errors.length ? { errors } : { data };
}

/** Plan names must be unique (case-insensitive): two "Pro" tiers are indistinguishable in every dropdown. */
async function planNameTaken(name: string, exceptPlanId?: string) {
  const plans = await prisma.subscriptionPlan.findMany({ select: { plan_id: true, plan_name: true } });
  return plans.some(p => p.plan_id !== exceptPlanId && p.plan_name.trim().toLowerCase() === name.trim().toLowerCase());
}

/**
 * Non-blocking checks across plans: a dearer plan that gives less than a cheaper one is almost
 * always a typo (e.g. a price entered in dollars). Returned to the admin as warnings.
 */
async function planValueWarnings(plan: any): Promise<string[]> {
  if (!plan.is_active) return [];
  const others = await prisma.subscriptionPlan.findMany({ where: { is_active: true, NOT: { plan_id: plan.plan_id } } });
  const pages = (n: number) => (n === 0 ? Infinity : n);
  const warnings: string[] = [];
  for (const o of others) {
    if (o.price_monthly >= plan.price_monthly) continue; // only compare against cheaper plans
    const worse: string[] = [];
    if (plan.weekly_credits < o.weekly_credits) worse.push(`fewer weekly credits (${plan.weekly_credits} vs ${o.weekly_credits})`);
    if (pages(plan.max_pages_per_file) < pages(o.max_pages_per_file)) worse.push(`a lower page limit (${plan.max_pages_per_file || 'Unlimited'} vs ${o.max_pages_per_file || 'Unlimited'})`);
    if (plan.cost_multiplier > o.cost_multiplier) worse.push(`a higher cost multiplier (${plan.cost_multiplier}x vs ${o.cost_multiplier}x)`);
    if (worse.length) {
      warnings.push(`"${plan.plan_name}" (₹${plan.price_monthly}/mo) costs more than "${o.plan_name}" (₹${o.price_monthly}/mo) but has ${worse.join(', ')}.`);
    }
  }
  if (plan.allows_batch_processing && plan.max_batch_size < 2) {
    warnings.push(`"${plan.plan_name}" has Batch Processing on but a batch size of ${plan.max_batch_size}.`);
  }
  return warnings;
}

/** Users whose subscription points at this plan (stored as slug, legacy "plan-<slug>", or uuid). */
const countUsersOnPlan = (plan: { plan_slug: string; plan_id: string }) =>
  prisma.user.count({ where: { is_deleted: false, subscription_id: { in: [plan.plan_slug, `plan-${plan.plan_slug}`, plan.plan_id] } } });

app.post('/api/admin/plans', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { data, errors } = validatePlanInput(req.body, null);
    if (errors) return res.status(400).json({ error: errors.join(' '), errors });
    if (await prisma.subscriptionPlan.findUnique({ where: { plan_slug: data.plan_slug } })) {
      return res.status(409).json({ error: `A plan with the slug "${data.plan_slug}" already exists.` });
    }
    if (await planNameTaken(data.plan_name)) {
      return res.status(409).json({ error: `A plan named "${data.plan_name}" already exists.` });
    }
    const plan = await prisma.subscriptionPlan.create({ data });
    await writeAuditLog({
      user_id: req.user.id, action_type: 'CREATE', action_category: 'PLAN', table_name: 'SubscriptionPlan',
      record_id: plan.plan_id, new_values: plan, severity: 'warning'
    });
    res.json({ ...plan, warnings: await planValueWarnings(plan) });
  } catch (err: any) {
    console.error("Create plan failed:", err);
    res.status(500).json({ error: "Couldn't create the plan." });
  }
});

app.patch('/api/admin/plans/:id', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const existing = await prisma.subscriptionPlan.findUnique({ where: { plan_slug: req.params.id } });
    if (!existing) return res.status(404).json({ error: "Plan not found." });
    const { data, errors } = validatePlanInput(req.body, existing);
    if (errors) return res.status(400).json({ error: errors.join(' '), errors });
    if (data.plan_name !== undefined && await planNameTaken(data.plan_name, existing.plan_id)) {
      return res.status(409).json({ error: `A plan named "${data.plan_name}" already exists.` });
    }
    const plan = await prisma.subscriptionPlan.update({ where: { plan_slug: req.params.id }, data });
    const changed = Object.keys(data).filter(k => (existing as any)[k] !== (plan as any)[k]);
    await writeAuditLog({
      user_id: req.user.id, action_type: 'UPDATE', action_category: 'PLAN', table_name: 'SubscriptionPlan',
      record_id: plan.plan_id,
      old_values: Object.fromEntries(changed.map(k => [k, (existing as any)[k]])),
      new_values: Object.fromEntries(changed.map(k => [k, (plan as any)[k]])),
      severity: 'warning',
      notes: `Plan '${plan.plan_slug}' updated: ${changed.join(', ') || 'no changes'}`,
    });
    res.json({ ...plan, warnings: await planValueWarnings(plan) });
  } catch (err: any) {
    console.error("Update plan failed:", err);
    res.status(500).json({ error: "Couldn't update the plan." });
  }
});

app.delete('/api/admin/plans/:id', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const plan = await prisma.subscriptionPlan.findUnique({ where: { plan_slug: req.params.id } });
    if (!plan) return res.status(404).json({ error: "Plan not found." });
    if (plan.plan_slug === 'free') return res.status(400).json({ error: "The Free plan can't be deleted: it is every user's fallback plan." });
    const users = await countUsersOnPlan(plan);
    const subscriptions = await prisma.subscription.count({ where: { plan_id: plan.plan_id } });
    if (users > 0 || subscriptions > 0) {
      return res.status(409).json({
        error: `${users || subscriptions} user(s) are on "${plan.plan_name}". Move them to another plan first, or deactivate the plan instead so nobody new can choose it.`,
      });
    }
    await prisma.subscriptionPlan.delete({ where: { plan_slug: plan.plan_slug } });
    await writeAuditLog({
      user_id: req.user.id, action_type: 'DELETE', action_category: 'PLAN', table_name: 'SubscriptionPlan',
      record_id: plan.plan_id, old_values: plan, severity: 'warning', notes: `Plan '${plan.plan_slug}' deleted`,
    });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Delete plan failed:", err);
    res.status(500).json({ error: "Couldn't delete the plan." });
  }
});

// ── Coupons: validation, lookup and one-time redemption ────────────────────
const COUPON_TYPES = ['percent', 'fixed', 'free', 'none'];
const COUPON_CODE_RE = /^[A-Z0-9][A-Z0-9-]{2,29}$/;

/** Codes are stored upper-case; lookups accept any case (and exact legacy rows). */
async function findCoupon(rawCode: unknown, client: any = prisma): Promise<any> {
  const code = typeof rawCode === 'string' ? rawCode.trim() : '';
  if (!code || code.length > 60) return null;
  const upper = code.toUpperCase();
  const found = await client.coupon.findUnique({ where: { code: upper } });
  if (found || code === upper) return found;
  return client.coupon.findUnique({ where: { code } });
}

const couponUsable = (c: any) => !!c && c.is_active && !(c.usage_limit != null && c.used_count >= c.usage_limit);

class CouponError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/**
 * Use up one redemption of `coupon` for `userId`, atomically: the per-user redemption row is
 * created first (its unique key stops a double click from redeeming twice), and the use count
 * only goes up while it is still under the limit (so two users can't both take the last use).
 * `then` runs in the same transaction (e.g. add credits); if anything fails, nothing is kept.
 */
async function consumeCoupon<T>(coupon: any, userId: string, then: (tx: any) => Promise<T>): Promise<T> {
  try {
    return await prisma.$transaction(async (tx: any) => {
      await tx.userCouponRedemption.create({ data: { user_id: userId, coupon_code: coupon.code } });
      if (coupon.assigned_user_id) {
        // Personal vouchers are single-use: remove it (the redemption row keeps the history).
        const gone = await tx.coupon.deleteMany({ where: { coupon_id: coupon.coupon_id, assigned_user_id: userId } });
        if (gone.count !== 1) throw new CouponError(404, "Invalid or expired coupon code");
      } else {
        const where: any = { coupon_id: coupon.coupon_id, is_active: true };
        if (coupon.usage_limit != null) where.used_count = { lt: coupon.usage_limit };
        const used = await tx.coupon.updateMany({ where, data: { used_count: { increment: 1 } } });
        if (used.count !== 1) throw new CouponError(404, "This voucher has just run out of uses.");
      }
      return then(tx);
    });
  } catch (err: any) {
    if (err?.code === 'P2002') throw new CouponError(403, "Forbidden: You have already redeemed this voucher.");
    throw err;
  }
}

/** Validate an admin coupon create/update. Returns clean data or the problems. */
function validateCouponInput(body: any, existing: any | null): { data?: any; errors?: string[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { errors: ['Invalid request body.'] };
  const errors: string[] = [];
  const data: any = {};
  const allowed = new Set(['code', 'discount_type', 'discount_value', 'free_credits', 'description', 'usage_limit', 'is_active']);
  for (const key of Object.keys(body)) if (!allowed.has(key)) errors.push(`Unknown or read-only field "${key}".`);

  if (body.code !== undefined) {
    const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
    if (existing) {
      if (code !== existing.code) errors.push("A voucher's code can't be changed: redemptions refer to it.");
    } else if (!COUPON_CODE_RE.test(code)) errors.push('Code must be 3-30 letters, digits or dashes (e.g. MONSOON30).');
    else data.code = code;
  } else if (!existing) errors.push('Code is required.');

  if (body.discount_type !== undefined) {
    if (!COUPON_TYPES.includes(body.discount_type)) errors.push(`Discount type must be one of: ${COUPON_TYPES.join(', ')}.`);
    else data.discount_type = body.discount_type;
  }
  if (body.discount_value !== undefined) {
    const v = Number(body.discount_value);
    if (typeof body.discount_value === 'boolean' || body.discount_value === null || !Number.isFinite(v)) errors.push('Discount value must be a number.');
    else data.discount_value = Math.round(v * 100) / 100;
  }
  if (body.free_credits !== undefined) {
    const v = Number(body.free_credits);
    if (body.free_credits === null || !Number.isInteger(v) || v < 0 || v > 100000) errors.push('Free credits must be a whole number from 0 to 100,000.');
    else data.free_credits = v;
  }
  if (body.description !== undefined) {
    const d = body.description;
    if (d !== null && typeof d !== 'string') errors.push('Description must be text.');
    else if (String(d ?? '').trim().length > 200) errors.push('Description must be at most 200 characters.');
    else data.description = String(d ?? '').trim() || null;
  }
  if (body.usage_limit !== undefined) {
    if (body.usage_limit === null || body.usage_limit === '') data.usage_limit = null;
    else {
      const v = Number(body.usage_limit);
      if (!Number.isInteger(v) || v < 1 || v > 1000000) errors.push('Usage limit must be a whole number from 1 to 1,000,000, or empty for unlimited.');
      else data.usage_limit = v;
    }
  }
  if (body.is_active !== undefined) {
    if (typeof body.is_active !== 'boolean') errors.push('Active must be true or false.');
    else data.is_active = body.is_active;
  }
  if (errors.length) return { errors };

  // Rules on the coupon as it would be after this change.
  const merged: any = { discount_type: 'none', discount_value: 0, free_credits: 0, usage_limit: null, used_count: 0, is_active: true, ...(existing || {}), ...data };
  if (merged.discount_type === 'free') data.discount_value = merged.discount_value = 100;
  if (merged.discount_type === 'none') data.discount_value = merged.discount_value = 0;
  if (merged.discount_type === 'percent' && !(merged.discount_value >= 1 && merged.discount_value <= 100)) errors.push('A percentage discount must be between 1 and 100.');
  if (merged.discount_type === 'fixed' && !(merged.discount_value > 0 && merged.discount_value <= 100000)) errors.push('A fixed discount must be more than ₹0 (at most ₹100,000).');
  if (merged.discount_type === 'none' && !(merged.free_credits > 0)) errors.push('A voucher needs a discount, free credits, or both.');
  if (existing && merged.usage_limit != null && merged.usage_limit < merged.used_count) {
    errors.push(`It has already been used ${merged.used_count} time(s); the limit can't be lower than that.`);
  }
  if (existing && data.is_active === true && merged.usage_limit != null && merged.used_count >= merged.usage_limit) {
    errors.push('This voucher has no uses left: raise its usage limit to reactivate it.');
  }
  return errors.length ? { errors } : { data };
}

app.get('/api/admin/coupons', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const coupons = await prisma.coupon.findMany({ orderBy: { created_at: 'desc' }});
    res.json(coupons);
  } catch (err: any) {
    console.error("List coupons failed:", err);
    res.status(500).json({ error: "Couldn't load vouchers." });
  }
});

app.post('/api/admin/coupons', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { data, errors } = validateCouponInput(req.body, null);
    if (errors) return res.status(400).json({ error: errors.join(' '), errors });
    if (await findCoupon(data.code)) return res.status(409).json({ error: `The code "${data.code}" already exists.` });
    const coupon = await prisma.coupon.create({ data });
    await writeAuditLog({
      user_id: req.user.id, action_type: 'CREATE', action_category: 'COUPON', table_name: 'Coupon',
      record_id: coupon.coupon_id, new_values: coupon, severity: 'warning', notes: `Voucher '${coupon.code}' created`,
    });
    res.json(coupon);
  } catch (err: any) {
    console.error("Create coupon failed:", err);
    res.status(500).json({ error: "Couldn't create the voucher." });
  }
});

app.patch('/api/admin/coupons/:id', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const existing = await prisma.coupon.findUnique({ where: { coupon_id: req.params.id } });
    if (!existing) return res.status(404).json({ error: "Voucher not found." });
    const { data, errors } = validateCouponInput(req.body, existing);
    if (errors) return res.status(400).json({ error: errors.join(' '), errors });
    const coupon = await prisma.coupon.update({ where: { coupon_id: existing.coupon_id }, data });
    const changed = Object.keys(data).filter(k => (existing as any)[k] !== (coupon as any)[k]);
    await writeAuditLog({
      user_id: req.user.id, action_type: 'UPDATE', action_category: 'COUPON', table_name: 'Coupon', record_id: coupon.coupon_id,
      old_values: Object.fromEntries(changed.map(k => [k, (existing as any)[k]])),
      new_values: Object.fromEntries(changed.map(k => [k, (coupon as any)[k]])),
      severity: 'warning', notes: `Voucher '${coupon.code}' updated: ${changed.join(', ') || 'no changes'}`,
    });
    res.json(coupon);
  } catch (err: any) {
    console.error("Update coupon failed:", err);
    res.status(500).json({ error: "Couldn't update the voucher." });
  }
});

app.delete('/api/admin/coupons/:id', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const coupon = await prisma.coupon.findUnique({ where: { coupon_id: req.params.id } });
    if (!coupon) return res.status(404).json({ error: "Voucher not found." });
    // A used voucher is part of people's history (and blocks re-use of its code); keep it.
    const redemptions = await prisma.userCouponRedemption.count({ where: { coupon_code: coupon.code } });
    if (coupon.used_count > 0 || redemptions > 0) {
      return res.status(409).json({
        error: `"${coupon.code}" has been redeemed ${Math.max(coupon.used_count, redemptions)} time(s). Deactivate it instead so nobody else can use it.`,
      });
    }
    await prisma.coupon.delete({ where: { coupon_id: coupon.coupon_id } });
    await writeAuditLog({
      user_id: req.user.id, action_type: 'DELETE', action_category: 'COUPON', table_name: 'Coupon',
      record_id: coupon.coupon_id, old_values: coupon, severity: 'warning', notes: `Voucher '${coupon.code}' deleted`,
    });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Delete coupon failed:", err);
    res.status(500).json({ error: "Couldn't delete the voucher." });
  }
});

app.post('/api/admin/manual', authenticateToken, requireRole('admin'), upload.single('manual'), async (req: any, res: any) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file provided" });
    }
    
    // Accept only PDF
    if (req.file.mimetype !== 'application/pdf' && !req.file.originalname.toLowerCase().endsWith('.pdf')) {
      return res.status(400).json({ error: "Only PDF files are allowed for the user manual." });
    }

    const publicDir = path.resolve(process.cwd(), 'public');
    const filePath = path.join(publicDir, 'DuplexPro_User_Manual.pdf');
    
    if (!fs.existsSync(publicDir)) {
      fs.mkdirSync(publicDir, { recursive: true });
    }

    fs.writeFileSync(filePath, req.file.buffer);
    
    res.json({ success: true, message: "User manual updated successfully" });
  } catch (err: any) {
    console.error("Error updating manual:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});


app.get('/api/coupons/:code', async (req: any, res: any) => {
  try {
    const coupon = await findCoupon(req.params.code);
    if (!couponUsable(coupon)) {
      return res.status(404).json({ error: "Invalid or expired coupon code" });
    }

    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    
    if (token) {
      try {
        const decoded: any = jwt.verify(token, JWT_SECRET);
        
        if (coupon.assigned_user_id && decoded.id !== coupon.assigned_user_id) {
          return res.status(403).json({ error: "Forbidden: This voucher belongs to a different user" });
        }

        const existingRedemption = await prisma.userCouponRedemption.findUnique({
          where: {
            user_id_coupon_code: { user_id: decoded.id, coupon_code: coupon.code }
          }
        });
        if (existingRedemption) {
          return res.status(403).json({ error: "Forbidden: You have already redeemed this voucher." });
        }
      } catch (err) {
        if (coupon.assigned_user_id) return res.status(403).json({ error: "Forbidden: Invalid token" });
      }
    } else if (coupon.assigned_user_id) {
      return res.status(401).json({ error: "Unauthorized: Please log in to use this personal voucher" });
    }

    res.json(coupon);
  } catch (err: any) {
    console.error("Coupon lookup failed:", err);
    res.status(500).json({ error: "Couldn't check the voucher. Please try again." });
  }
});

app.post('/api/coupons/:code/redeem', authenticateToken, async (req: any, res: any) => {
  try {
    const coupon = await findCoupon(req.params.code);
    if (!couponUsable(coupon)) {
      return res.status(404).json({ error: "Invalid or expired coupon code" });
    }
    if (coupon.assigned_user_id && coupon.assigned_user_id !== req.user.id) {
      return res.status(403).json({ error: "Forbidden: This voucher belongs to a different user" });
    }
    if (!(coupon.free_credits > 0)) {
      return res.status(400).json({ error: "This coupon does not provide free credits. Apply it at checkout instead." });
    }

    const updatedUser = await consumeCoupon<{ credit_balance: number }>(coupon, req.user.id, (tx: any) => tx.user.update({
      where: { user_id: req.user.id },
      data: { credit_balance: { increment: coupon.free_credits } },
      select: { credit_balance: true }
    }));

    await writeAuditLog({
      user_id: req.user.id,
      action_type: 'redeem_coupon',
      action_category: 'commerce',
      table_name: 'User',
      record_id: req.user.id,
      new_values: { coupon_code: coupon.code, free_credits: coupon.free_credits, new_balance: updatedUser.credit_balance },
      severity: 'info',
      api_endpoint: `/api/coupons/${coupon.code}/redeem`,
      http_method: 'POST',
      notes: `User redeemed coupon '${coupon.code}' for ${coupon.free_credits} credits.`,
    });

    return res.json({ success: true, message: `Successfully claimed ${coupon.free_credits} credits!`, new_balance: updatedUser.credit_balance });
  } catch (err: any) {
    if (err instanceof CouponError) return res.status(err.status).json({ error: err.message });
    console.error("Redeem coupon failed:", err);
    res.status(500).json({ error: "Couldn't redeem the voucher. Please try again." });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// NOTIFICATIONS & COUPONS (User facing & Admin assigning)
// ════════════════════════════════════════════════════════════════════════════

app.post('/api/admin/users/:userId/send-coupon', authenticateToken, requireRole('admin'), async (req: any, res: any) => {
  try {
    const { userId } = req.params;
    const { coupon_code } = req.body;
    if (typeof coupon_code !== 'string' || !coupon_code.trim()) return res.status(400).json({ error: "coupon_code is required" });

    const coupon = await findCoupon(coupon_code);
    if (!coupon) return res.status(404).json({ error: "Coupon not found" });

    const notif = await prisma.notification.create({
      data: {
        user_id: userId,
        title: "You received a new printing voucher!",
        message: `Admin sent you a voucher: ${coupon.description}. Apply it at checkout.`,
        coupon_code: coupon.code
      }
    });
    res.json({ success: true, notification: notif });
  } catch (err: any) {
    console.error("Send coupon failed:", err);
    res.status(500).json({ error: "Couldn't send the voucher." });
  }
});

app.get('/api/users/me/notifications', authenticateToken, async (req: any, res: any) => {
  try {
    const notifications = await prisma.notification.findMany({
      where: { user_id: req.user.id },
      orderBy: { created_at: 'desc' },
      take: 20
    });
    res.json(notifications);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/users/me/notifications/:id/read', authenticateToken, async (req: any, res: any) => {
  try {
    const notif = await prisma.notification.update({
      where: { notification_id: req.params.id },
      data: { is_read: true }
    });
    res.json(notif);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// SUBSCRIPTIONS (User facing)
// ════════════════════════════════════════════════════════════════════════════



app.post('/api/webhooks/stripe', async (req: any, res: any) => {
  try {
    const event = req.body;
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        console.log(`Payment received for session: ${session.id}`);
        break;
      }
      default:
        console.log(`Unhandled event type ${event.type}`);
    }
    res.json({ received: true });
  } catch (err) {
    res.status(400).send(`Webhook Error`);
  }
});

// ════════════════════════════════════════════════════════════════════════════
// ANALYTICS / USER STATS
// ════════════════════════════════════════════════════════════════════════════

app.get('/api/users/me/stats', authenticateToken, async (req: any, res: any) => {
  try {
    const user_id = req.user.id;
    const generatedPdfs = await prisma.generatedPdf.aggregate({
      where: { user_id, is_deleted: false },
      _sum: { total_pages_original: true, estimated_paper_saved: true }
    });
    const totalUploads = await prisma.pdfUpload.count({
      where: { user_id, is_deleted: false }
    });
    res.json({
      total_uploads: totalUploads,
      total_pages_processed: generatedPdfs._sum.total_pages_original || 0,
      total_paper_saved: generatedPdfs._sum.estimated_paper_saved || 0
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Server error" });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// AI ROUTE
// ════════════════════════════════════════════════════════════════════════════

app.post("/api/notes/analyze", async (req, res) => {
  try {
    const { filename, pageCount, category, topic, sampleText } = req.body;

    const notesSummaryPrompt = `
      You are an expert academic print optimizer and layout strategist.
      Analyze the following student uploaded note document metadata and sample concepts:
      - Document Name: ${filename || "Study_Notes.pdf"}
      - Total Page Count: ${pageCount || 20}
      - Study Subject Category: ${category || "General Academic / Revision notes"}
      - Detailed Topic details: ${topic || "University notes description"}
      - Sample topics or text snippet: "${sampleText || "No sample extracted"}"

      Recommend one of the printable Imposition Layout presets that would optimize printing:
      1. "booklet" (for reading like a dense physical brochure, fits 4 booklet pages on 1 folded sheet)
      2. "makaut" (for compact exam lecture slides, 4 pages per sheet 2x2 grid, high compact margins)
      3. "gate" (extremely dense layout, 9 pages per sheet 3x3 grid, zero margins, high density reference manuals)
      4. "exam" (moderate layout, 6 pages per sheet 2x3 grid, for quick mid-term scanning sheets)
      5. "jee" (6 pages per sheet for JEE/NEET numerical heavy MCQ content)
      6. "custom" (general standard prints)

      Provide the recommendation in structured JSON format with:
      - presetRecommended: one of the strings: "booklet", "makaut", "gate", "exam", "jee", "custom"
      - explanation: a student-friendly explanation of why this preset saves paper and helps their revision.
      - compressionRatioAdvice: how much notes spacing they save.
      - estimatedPagesReduction: short summary (e.g., "Saves 15 physical sheets of paper")
      - cheatSheetSummary: an ultra-dense markdown-formatted "Pocket Revision Summary".
    `;

    const client = getGemini();
    const response = await client.models.generateContent({
      model: "gemini-3.5-flash",
      contents: notesSummaryPrompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          required: ["presetRecommended", "explanation", "compressionRatioAdvice", "estimatedPagesReduction", "cheatSheetSummary"],
          properties: {
            presetRecommended: { type: Type.STRING },
            explanation: { type: Type.STRING },
            compressionRatioAdvice: { type: Type.STRING },
            estimatedPagesReduction: { type: Type.STRING },
            cheatSheetSummary: { type: Type.STRING },
          },
        },
      },
    });

    const jsonText = response.text || "{}";
    const parsedData = JSON.parse(jsonText.trim());
    return res.json(parsedData);

  } catch (error: any) {
    console.error("Gemini optimization error:", error);
    return res.status(500).json({
      error: true,
      message: error.message || "Failed to parse notes with Gemini.",
      presetRecommended: "makaut",
      explanation: "We estimated an optimized 4-in-1 layout to compress your slide decks safely for active revision.",
      compressionRatioAdvice: "Reduces physical notes foot-print by 75% on standard duplex systems.",
      estimatedPagesReduction: "Saves 3 physical sheets of paper for every 4 pages.",
      cheatSheetSummary: "### Fallback Study Tips\n\n* **Active Recall:** Cover specific segments of your 2x2 grid to self-test.\n* **Key Concepts:** Condense math formulas onto cell horizontal margins.",
    });
  }
});

// GET /api/settings/footer — public route for footer links
app.get('/api/settings/footer', async (req: any, res: any) => {
  try {
    const settings = await prisma.siteSetting.findMany({
      where: {
        key: {
          in: ['link_ios', 'link_android', 'link_privacy', 'link_terms', 'link_support']
        }
      }
    });
    // Convert array to a key-value map
    const settingsMap = settings.reduce((acc: any, curr: any) => ({...acc, [curr.key]: curr.value}), {});
    res.json(settingsMap);
  } catch (err: any) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// TERMINAL STARTUP DASHBOARD
// ════════════════════════════════════════════════════════════════════════════

// ANSI color helpers — no external dep needed
const c = {
  reset:   '\x1b[0m',
  bold:    '\x1b[1m',
  dim:     '\x1b[2m',
  // foreground
  white:   '\x1b[97m',
  gray:    '\x1b[90m',
  green:   '\x1b[92m',
  yellow:  '\x1b[93m',
  red:     '\x1b[91m',
  blue:    '\x1b[94m',
  cyan:    '\x1b[96m',
  magenta: '\x1b[95m',
  // background
  bgBlue:  '\x1b[44m',
  bgBlack: '\x1b[40m',
};

const ok   = `${c.green}●${c.reset}`;
const warn = `${c.yellow}●${c.reset}`;
const fail = `${c.red}●${c.reset}`;
const line = `${c.gray}${'─'.repeat(54)}${c.reset}`;

function statusRow(icon: string, label: string, value: string, note = '') {
  const padLabel = label.padEnd(20);
  const noteStr = note ? `  ${c.dim}${c.gray}(${note})${c.reset}` : '';
  console.log(`  ${icon}  ${c.bold}${padLabel}${c.reset}  ${value}${noteStr}`);
}

async function printStartupDashboard(port: number, mode: string) {
  // ── DB health check ───────────────────────────────────────────────────────
  let dbStatus = { ok: false, label: '', note: '' };
  try {
    await prisma.$queryRaw`SELECT 1`;
    const dbUrl = process.env.DATABASE_URL || '';
    const dbFile = dbUrl.includes('sqlite') ? dbUrl.split('/').pop()?.split('?')[0] || 'SQLite'
                 : dbUrl.split('@').pop()?.split('/').pop()?.split('?')[0] || 'Connected';
    dbStatus = { ok: true, label: `${c.green}Connected${c.reset}`, note: dbFile };
  } catch {
    dbStatus = { ok: false, label: `${c.red}DISCONNECTED${c.reset}`, note: 'Check DATABASE_URL' };
  }

  // ── Get LAN IP ────────────────────────────────────────────────────────────
  let lanIp = '0.0.0.0';
  try {
    const { networkInterfaces } = await import('os');
    const nets = networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const net of nets[name] || []) {
        if (net.family === 'IPv4' && !net.internal) {
          lanIp = net.address;
          break;
        }
      }
      if (lanIp !== '0.0.0.0') break;
    }
  } catch { /* ignore */ }

  console.log();
  console.log(`  ${c.bold}${c.bgBlue}${c.white}  DUPLEXPRO  ${c.reset}${c.bold}  Academic Optimizer${c.reset}  ${c.gray}v2.1${c.reset}`);
  console.log(`  ${line}`);

  // ── Server + Frontend ────────────────────────────────────────────────────
  statusRow(ok, 'Frontend (App)',
    `${c.bold}${c.cyan}http://localhost:${port}${c.reset}`,
    mode === 'production' ? 'PROD build' : 'DEV / Vite HMR live reload');
  statusRow(ok, 'API Server',
    `${c.cyan}http://localhost:${port}/api${c.reset}`,
    'Express REST backend');
  statusRow(ok, 'Network (LAN)',
    `${c.cyan}http://${lanIp}:${port}${c.reset}`,
    'share with devices on same Wi-Fi');

  console.log(`  ${line}`);

  // ── Database ────────────────────────────────────────────────────────────────
  statusRow(
    dbStatus.ok ? ok : fail,
    'Database (Prisma)',
    dbStatus.label,
    dbStatus.note
  );

  console.log(`  ${line}`);

  // ── Third-party services ───────────────────────────────────────────────────
  const geminiKey  = process.env.GEMINI_API_KEY;
  const googleId   = process.env.VITE_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID;
  const stripeKey  = process.env.STRIPE_SECRET_KEY;
  const jwtDefault = process.env.JWT_SECRET === undefined || process.env.JWT_SECRET === '';

  statusRow(
    geminiKey ? ok : warn,
    'Gemini AI',
    geminiKey ? `${c.green}Online${c.reset}` : `${c.yellow}Offline${c.reset}`,
    geminiKey ? `key •••${geminiKey.slice(-4)}` : 'GEMINI_API_KEY not set'
  );
  statusRow(
    googleId && googleId !== 'dummy_client_id' ? ok : warn,
    'Google OAuth',
    googleId && googleId !== 'dummy_client_id' ? `${c.green}Configured${c.reset}` : `${c.yellow}Disabled${c.reset}`,
    googleId && googleId !== 'dummy_client_id' ? `•••${googleId.slice(-6)}` : 'VITE_GOOGLE_CLIENT_ID not set'
  );
  statusRow(
    canSendEmail() && !emailIsSimulated() ? ok : warn,
    'Email (SMTP)',
    canSendEmail() && !emailIsSimulated() ? `${c.green}Configured${c.reset}` : canSendEmail() ? `${c.yellow}Console only${c.reset}` : `${c.red ?? c.yellow}MISSING${c.reset}`,
    describeMailer()
  );
  statusRow(
    firebaseEnabled() ? ok : warn,
    'Firebase Auth',
    firebaseEnabled() ? `${c.green}Configured${c.reset}` : `${c.yellow}Off${c.reset}`,
    describeFirebase()
  );
  statusRow(
    stripeKey ? ok : warn,
    'Stripe Webhooks',
    stripeKey ? `${c.green}Configured${c.reset}` : `${c.yellow}Offline${c.reset}`,
    stripeKey ? `key •••${stripeKey.slice(-4)}` : 'STRIPE_SECRET_KEY not set'
  );

  console.log(`  ${line}`);

  // ── Security & Config ──────────────────────────────────────────────────────
  statusRow(
    jwtDefault ? warn : ok,
    'JWT Secret',
    jwtDefault ? `${c.yellow}Default key${c.reset}` : `${c.green}Custom key set${c.reset}`,
    jwtDefault ? 'JWT_SECRET not set — change in production!' : 'from JWT_SECRET env'
  );
  const rateMax = mode === 'production' ? 100 : 500;
  statusRow(ok, 'Rate Limiter',
    `${c.green}Active${c.reset}`,
    `${rateMax} req / 15 min per IP`);
  statusRow(ok, 'Helmet (Security)',
    `${c.green}Active${c.reset}`,
    'CSP off for Vite HMR');
  statusRow(ok, 'CORS',
    `${c.green}Open${c.reset}`,
    mode === 'production' ? 'restrict origins in prod' : 'all origins allowed');

  console.log(`  ${line}`);

  // ── Environment ────────────────────────────────────────────────────────────
  statusRow(ok, 'Node Version',
    `${c.white}${process.version}${c.reset}`);
  statusRow(ok, 'Environment',
    mode === 'production'
      ? `${c.red}${c.bold}PRODUCTION${c.reset}`
      : `${c.yellow}${c.bold}DEVELOPMENT${c.reset}`,
    `NODE_ENV=${mode}`);
  statusRow(ok, 'PID',
    `${c.white}${process.pid}${c.reset}`,
    'use kill <PID> to stop');

  console.log(`  ${line}`);
  console.log(`  ${c.dim}${c.gray}Started at ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST${c.reset}`);
  console.log();
}

// ════════════════════════════════════════════════════════════════════════════
// VITE / STATIC SERVING
// ════════════════════════════════════════════════════════════════════════════

async function setupVite() {
  const mode = process.env.NODE_ENV || 'development';

  if (mode !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);

    app.use('*', async (req, res, next) => {
      const url = req.originalUrl;
      
      // Do not serve HTML fallback for API routes
      if (url.startsWith('/api')) {
        return res.status(404).json({ error: 'API route not found' });
      }

      try {
        let template = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
        template = await vite.transformIndexHtml(url, template);
        
        // Inject React Fast Refresh Preamble manually for custom server
        const reactPreamble = `
    <script type="module">
      import RefreshRuntime from '/@react-refresh'
      RefreshRuntime.injectIntoGlobalHook(window)
      window.$RefreshReg$ = () => {}
      window.$RefreshSig$ = () => (type) => type
      window.__vite_plugin_react_preamble_installed__ = true
    </script>`;
        template = template.replace('</head>', `${reactPreamble}\n  </head>`);

        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (e: any) {
        vite.ssrFixStacktrace(e);
        next(e);
      }
    });
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // --- SEED DATABASE ON BOOT ---
  try {
    console.log("Auto-seeding database on boot...");
    // Seed Roles
    const roles = [
      { role_name: 'student', role_slug: 'student', description: 'Standard student user', is_system_role: true, priority_level: 1 },
      { role_name: 'educator', role_slug: 'educator', description: 'Teacher/Educator', is_system_role: true, priority_level: 2 },
      { role_name: 'admin', role_slug: 'admin', description: 'System Administrator', is_system_role: true, priority_level: 100 },
      { role_name: 'superadmin', role_slug: 'superadmin', description: 'Super Administrator with unrestricted access', is_system_role: true, priority_level: 999 }
    ];
    for (const r of roles) {
      await prisma.role.upsert({ where: { role_slug: r.role_slug }, update: {}, create: r });
    }

    // Seed Subscription Plans (Exact PRD Implementation)
    const plans = [
      {
        plan_slug: 'free',
        plan_name: 'Free Student',
        plan_tier: 'free',
        price_monthly: 0,
        weekly_credits: 50,
        credit_rollover_limit: 0,
        max_pages_per_file: 40,
        max_file_size_mb: 15,
        cost_multiplier: 1.0,
        storage_limit_gb: 0,
        description: 'Standard offline printing. Core 2-Up & 4-Up imposition.',
        allows_batch_processing: false,
        allows_watermark_removal: false,
        allows_priority_processing: false,
        allows_custom_presets: false,
        is_active: true
      },
      {
        plan_slug: 'educator-pro',
        plan_name: 'Educator Pro',
        plan_tier: 'pro',
        price_monthly: 99,
        weekly_credits: 400,
        credit_rollover_limit: 0,
        max_pages_per_file: 200,
        max_file_size_mb: 45,
        cost_multiplier: 0.85,
        storage_limit_gb: 5,
        description: 'Unlocks Educator features. Moderate priority rendering queue.',
        allows_batch_processing: true,
        allows_watermark_removal: false,
        allows_priority_processing: true,
        allows_custom_presets: false,
        is_active: true
      },
      {
        plan_slug: 'pro',
        plan_name: 'Academic Pro',
        plan_tier: 'pro',
        price_monthly: 199,
        weekly_credits: 1000,
        credit_rollover_limit: 500,
        max_pages_per_file: 500,
        max_file_size_mb: 100,
        cost_multiplier: 0.85,
        storage_limit_gb: 15,
        description: 'Unlocks 9-Up and 16-Up dense grids. Priority rendering queue.',
        allows_batch_processing: true,
        allows_watermark_removal: true,
        allows_priority_processing: true,
        allows_custom_presets: true,
        is_active: true
      },
      {
        plan_slug: 'elite',
        plan_name: 'Revision Elite',
        plan_tier: 'enterprise',
        price_monthly: 499,
        weekly_credits: 3000,
        credit_rollover_limit: 99999,
        max_pages_per_file: 0,
        max_file_size_mb: 250,
        cost_multiplier: 0.70,
        storage_limit_gb: 50,
        description: 'Massive savings on estimated print cost. Unlocks "No Margin" support. 24/7 SLA.',
        allows_batch_processing: true,
        allows_watermark_removal: true,
        allows_priority_processing: true,
        allows_custom_presets: true,
        is_active: true
      }
    ];
    for (const p of plans) {
      // Create missing plans only: overwriting on every boot silently undid admins' edits.
      await prisma.subscriptionPlan.upsert({ where: { plan_slug: p.plan_slug }, update: {}, create: { ...p, currency_code: PLATFORM_CURRENCY } });
    }
    // Prices were always shown and charged as rupees, but rows defaulted to "USD". Relabel them once;
    // nothing else reads currency_code, so no price changes.
    await prisma.subscriptionPlan.updateMany({ where: { NOT: { currency_code: PLATFORM_CURRENCY } }, data: { currency_code: PLATFORM_CURRENCY } });

    // Seed Coupons (Exact PRD Implementation)
    const coupons = [
      { code: 'FREEPRINT', discount_type: 'free', discount_value: 100, usage_limit: 3, description: 'Promotional system voucher. Grants 100% free physical print outs.', is_active: true },
      { code: 'STUDYBUDDY', discount_type: 'percent', discount_value: 25, usage_limit: 5, description: 'Academic peer code. Deducts 25% of final printing bills.', is_active: true },
      { code: 'HALFOFF', discount_type: 'percent', discount_value: 50, usage_limit: null, description: 'Midterm revision voucher. Shaves coupon discount height in half.', is_active: true },
      { code: 'TEACHERCARE', discount_type: 'fixed', discount_value: 20, usage_limit: 10, description: 'Lecture notes promotion. Deducts flat ₹20 rupees from totals.', is_active: true }
    ];
    for (const c of coupons) {
      // Create missing coupons only: overwriting re-enabled coupons an admin had deactivated.
      await prisma.coupon.upsert({ where: { code: c.code }, update: {}, create: c });
    }
  } catch(e) { console.error("Seeding error:", e); }
  // -----------------------------

  app.listen(PORT, "0.0.0.0", async () => {
    await printStartupDashboard(PORT, mode);
  });
}

setupVite().catch((err) => {
  console.error(`\n${c.red}✖  Fatal: Failed to start server${c.reset}`);
  console.error(err);
  process.exit(1);
});

