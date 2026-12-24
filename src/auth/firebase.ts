import type { Auth, User } from "firebase/auth";

/**
 * Firebase Authentication for email/password accounts (browser side).
 *
 * Firebase creates the account, emails the verification link and the password-reset link.
 * After a verified sign-in, the ID token is exchanged at /api/auth/firebase for this app's own
 * session token, and the Firebase session is dropped (it is kept in memory only, never stored),
 * so AuthContext remains the single source of truth for who is logged in.
 *
 * Switched on by the VITE_FIREBASE_* variables; without them the app keeps using emailed codes.
 * The SDK is imported on first use, so it adds nothing to the bundle while Firebase is off.
 */

const env = (import.meta as any).env ?? {};
const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");

const config = {
  apiKey: clean(env.VITE_FIREBASE_API_KEY),
  authDomain: clean(env.VITE_FIREBASE_AUTH_DOMAIN),
  projectId: clean(env.VITE_FIREBASE_PROJECT_ID),
  appId: clean(env.VITE_FIREBASE_APP_ID) || undefined,
};

export const FIREBASE_ENABLED = !!(config.apiKey && config.authDomain && config.projectId);

let authPromise: Promise<Auth> | null = null;

async function getFirebaseAuth(): Promise<Auth> {
  if (!FIREBASE_ENABLED) throw new Error("Firebase is not configured");
  if (!authPromise) {
    authPromise = (async () => {
      const [{ initializeApp, getApps }, { initializeAuth, inMemoryPersistence }] = await Promise.all([
        import("firebase/app"),
        import("firebase/auth"),
      ]);
      const app = getApps()[0] ?? initializeApp(config);
      const auth = initializeAuth(app, { persistence: inMemoryPersistence });
      auth.useDeviceLanguage(); // verification and reset emails in the user's language
      return auth;
    })();
    authPromise.catch(() => { authPromise = null; }); // let a failed SDK download be retried
  }
  return authPromise;
}

const authApi = () => import("firebase/auth");

/** Firebase error codes that mean "wrong email or password" (or no such Firebase account). */
const CREDENTIAL_CODES = new Set([
  "auth/invalid-credential",
  "auth/invalid-login-credentials",
  "auth/wrong-password",
  "auth/user-not-found",
]);

export function isFirebaseCredentialError(err: unknown): boolean {
  return CREDENTIAL_CODES.has((err as any)?.code);
}

export function firebaseErrorCode(err: unknown): string | undefined {
  const code = (err as any)?.code;
  return typeof code === "string" && code.startsWith("auth/") ? code : undefined;
}

/** A message for people, from a Firebase error. */
export function firebaseErrorMessage(err: unknown): string {
  switch (firebaseErrorCode(err)) {
    case "auth/email-already-in-use":
      return "An account with this email already exists. Log in instead, or use \"Forgot your password?\".";
    case "auth/invalid-email":
      return "Enter a valid email address, like name@example.com.";
    case "auth/weak-password":
      return "That password is too weak. Use 8+ characters with an uppercase letter, a number and a symbol.";
    case "auth/password-does-not-meet-requirements":
      return "That password doesn't meet the password rules. Use 8+ characters with an uppercase letter, a number and a symbol.";
    case "auth/invalid-credential":
    case "auth/invalid-login-credentials":
    case "auth/wrong-password":
    case "auth/user-not-found":
      return "Incorrect email or password.";
    case "auth/user-disabled":
      return "This account has been disabled. Please contact support.";
    case "auth/too-many-requests":
    case "auth/quota-exceeded":
      return "Too many attempts. Please wait a few minutes and try again.";
    case "auth/network-request-failed":
      return "Can't reach the sign-in service. Check your internet connection and try again.";
    case "auth/operation-not-allowed":
    case "auth/configuration-not-found":
      return "Email sign-in isn't enabled yet. Please continue with Google, or try again later.";
    case "auth/api-key-not-valid.-please-pass-a-valid-api-key.":
    case "auth/invalid-api-key":
    case "auth/app-not-authorized":
    case "auth/unauthorized-domain":
      return "Sign-in isn't set up correctly on this site. Please contact support.";
    case "auth/requires-recent-login":
    case "auth/user-token-expired":
    case "auth/no-current-user":
      return "Your sign-in timed out. Please log in again.";
    default:
      return "Something went wrong. Please try again.";
  }
}

function currentUserOrThrow(auth: Auth): User {
  if (!auth.currentUser) {
    throw Object.assign(new Error("No Firebase user"), { code: "auth/no-current-user" });
  }
  return auth.currentUser;
}

/** Creates the Firebase account and emails the verification link. The user stays signed in (in memory) until verified. */
export async function firebaseSignUp(email: string, password: string, name: string): Promise<void> {
  const auth = await getFirebaseAuth();
  const { createUserWithEmailAndPassword, updateProfile, sendEmailVerification } = await authApi();
  const { user } = await createUserWithEmailAndPassword(auth, email, password);
  if (name) await updateProfile(user, { displayName: name }).catch(() => { /* cosmetic */ });
  await sendEmailVerification(user);
}

/**
 * Signs in. Returns the ID token when the email is verified; otherwise re-sends the link
 * (ignoring Firebase's resend throttle) and returns { verified: false }.
 */
export async function firebaseSignIn(email: string, password: string): Promise<{ verified: true; idToken: string } | { verified: false }> {
  const auth = await getFirebaseAuth();
  const { signInWithEmailAndPassword, sendEmailVerification } = await authApi();
  const { user } = await signInWithEmailAndPassword(auth, email, password);
  if (user.emailVerified) return { verified: true, idToken: await user.getIdToken(true) };
  await sendEmailVerification(user).catch(err => {
    if (firebaseErrorCode(err) !== "auth/too-many-requests") throw err;
  });
  return { verified: false };
}

/** After the user clicked the link: the fresh ID token if verified, null if not yet. */
export async function firebaseVerifiedToken(): Promise<string | null> {
  const auth = await getFirebaseAuth();
  const user = currentUserOrThrow(auth);
  await user.reload();
  if (!user.emailVerified) return null;
  return user.getIdToken(true); // force refresh so the token carries email_verified: true
}

export async function firebaseResendVerification(): Promise<void> {
  const auth = await getFirebaseAuth();
  const { sendEmailVerification } = await authApi();
  await sendEmailVerification(currentUserOrThrow(auth));
}

/** Firebase emails a link to its own page for choosing a new password. Unknown emails are not revealed. */
export async function firebaseSendPasswordReset(email: string): Promise<void> {
  const auth = await getFirebaseAuth();
  const { sendPasswordResetEmail } = await authApi();
  try {
    await sendPasswordResetEmail(auth, email);
  } catch (err) {
    // Projects without email-enumeration protection report unknown emails; answer the same either way.
    if (firebaseErrorCode(err) !== "auth/user-not-found") throw err;
  }
}

export async function firebaseSignOut(): Promise<void> {
  if (!FIREBASE_ENABLED || !authPromise) return;
  try {
    const auth = await authPromise;
    const { signOut } = await authApi();
    await signOut(auth);
  } catch {
    /* nothing to sign out of */
  }
}
