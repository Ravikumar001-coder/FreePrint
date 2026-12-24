import { initializeApp, getApps, type App } from "firebase-admin/app";
import { getAuth, type Auth, type DecodedIdToken } from "firebase-admin/auth";

/**
 * Firebase Authentication, server side.
 *
 * Firebase owns email/password sign-up, the verification email and the password reset email.
 * This server only verifies the ID token the browser sends after a Firebase sign-in, then issues
 * its own session token as usual. Verifying ID tokens needs only the project id (Google's public
 * signing keys are fetched automatically), so no service-account key is required.
 *
 * Read lazily so it reflects the environment at call time, not at import time.
 */
export function firebaseProjectId(): string {
  return (process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || "").trim();
}

/**
 * With FIREBASE_AUTH_EMULATOR_HOST set, firebase-admin accepts unsigned tokens (for the local
 * emulator). Anyone could then forge a sign-in, so Firebase stays off in production if it's set.
 */
function emulatorInProduction(): boolean {
  const isProduction = process.env.NODE_ENV === "production" || (process.argv[1] || "").endsWith("server.cjs");
  return isProduction && !!process.env.FIREBASE_AUTH_EMULATOR_HOST;
}

export function firebaseEnabled(): boolean {
  return firebaseProjectId().length > 0 && !emulatorInProduction();
}

let cachedAuth: { projectId: string; auth: Auth } | null = null;

function adminAuth(): Auth | null {
  if (!firebaseEnabled()) return null;
  const projectId = firebaseProjectId();
  if (cachedAuth?.projectId === projectId) return cachedAuth.auth;
  const name = `duplexpro-${projectId}`;
  const app: App = getApps().find(a => a.name === name) ?? initializeApp({ projectId }, name);
  cachedAuth = { projectId, auth: getAuth(app) };
  return cachedAuth.auth;
}

/** Verifies signature, expiry, audience and issuer. Throws on any invalid token. */
export async function verifyFirebaseIdToken(idToken: string): Promise<DecodedIdToken> {
  const auth = adminAuth();
  if (!auth) throw new Error("Firebase is not configured");
  return auth.verifyIdToken(idToken);
}

export function describeFirebase(): string {
  const projectId = firebaseProjectId();
  if (projectId && emulatorInProduction()) return "OFF: unset FIREBASE_AUTH_EMULATOR_HOST in production";
  return projectId ? `project ${projectId}` : "FIREBASE_PROJECT_ID not set (email sign-up uses SMTP codes)";
}
