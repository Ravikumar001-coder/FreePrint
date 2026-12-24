import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { googleLogout } from "@react-oauth/google";
import { useToast } from "../components/ui/toast";
import {
  FIREBASE_ENABLED, firebaseSignUp, firebaseSignIn, firebaseVerifiedToken, firebaseResendVerification,
  firebaseSendPasswordReset, firebaseSignOut, firebaseErrorMessage, firebaseErrorCode, isFirebaseCredentialError,
} from "./firebase";

/**
 * Single source of truth for authentication.
 *
 * The token and the user live in ONE state object, so they can never
 * disagree (the old App.tsx kept them in two separate useStates plus a
 * separately-persisted plan id, which is how the header could show
 * "Tier: REVISION ELITE" while the rest of the UI thought you were logged out).
 */

export type AuthMode = "login" | "register" | "verify-email" | "check-inbox" | "forgot-password" | "reset-password";

/** Result of a step that needs the email confirmed (sign-up, or login to an unverified account). */
export interface VerificationPending {
  email: string;
  message: string;
  /** "code": type the emailed 6-digit code. "link": click the Firebase link in the email. */
  method: "code" | "link";
  /** Code method only: opaque token from register/login, required to verify or resend. */
  token: string;
  /** Only on development servers without SMTP: the code, so it can be filled in. */
  devCode?: string;
}

export interface AuthUser {
  user_id: string;
  email: string;
  full_name?: string | null;
  username?: string | null;
  avatar_url?: string | null;
  subscription_id?: string | null;
  credit_balance?: number;
  role?: { role_slug?: string; role_name?: string } | null;
  [key: string]: any;
}

interface Session {
  token: string;
  user: AuthUser | null; // null only while the user for a stored token is still being fetched
}

interface AuthModalState {
  open: boolean;
  mode: AuthMode;
  reason?: string;
  resetToken?: string;
  /** Changes on every open so the modal can reset its internal form state. */
  nonce: number;
}

export interface OpenAuthModalOptions {
  mode?: AuthMode;
  /** Short line shown under the title, e.g. why login is needed. */
  reason?: string;
  /** Runs once after a successful login/sign-up (the action the user was trying to do). */
  onSuccess?: () => void;
}

interface AuthContextValue {
  user: AuthUser | null;
  token: string | null;
  isAuthenticated: boolean;
  /** True while a stored session is being verified with the server on page load. */
  isLoading: boolean;
  /** The user's subscription id/slug, "free" when they have none, null when logged out. */
  tier: string | null;
  isAdmin: boolean;

  /** Rejects with AuthError code "EMAIL_NOT_VERIFIED" (data: VerificationPending) when the email needs verifying. */
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string) => Promise<VerificationPending>;
  verifyEmail: (email: string, code: string, token: string) => Promise<void>;
  resendVerification: (email: string, token: string) => Promise<{ message: string; devCode?: string; token: string }>;
  /** Link method: finishes sign-in once the link was clicked. Resolves false if it hasn't been yet. */
  completeLinkVerification: () => Promise<boolean>;
  resendVerificationLink: () => Promise<void>;
  /** True when email/password accounts go through Firebase (verification and reset by emailed link). */
  usesEmailLinks: boolean;
  loginWithGoogle: (credential: string) => Promise<void>;
  requestPasswordReset: (email: string) => Promise<{ message: string; devResetToken?: string }>;
  resetPassword: (token: string, newPassword: string) => Promise<string>;
  logout: (options?: { silent?: boolean }) => void;
  /** Revokes every session of this account except this one (e.g. after a password reset). */
  logoutOtherDevices: () => Promise<void>;
  refreshUser: () => Promise<void>;
  updateUser: (patch: Partial<AuthUser>) => void;
  /** fetch() that adds the bearer token and ends the session if the server rejects it. */
  authFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

  authModal: AuthModalState;
  openAuthModal: (options?: OpenAuthModalOptions) => void;
  closeAuthModal: () => void;
}

const TOKEN_KEY = "imposer_token";
const USER_KEY = "imposer_user";
/** Old builds persisted the plan separately from the session; it leaked across logouts. */
const LEGACY_PLAN_KEY = "imposer_current_plan_id";

export const NETWORK_ERROR_MESSAGE = "Can't reach the server. Check your internet connection and try again.";

export class AuthError extends Error {
  status?: number;
  /** Machine-readable reason from the server, e.g. "EMAIL_NOT_VERIFIED". */
  code?: string;
  data?: any;
  constructor(message: string, status?: number, code?: string, data?: any) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

/** Parse a JSON body without throwing on empty or HTML responses (e.g. a 502 page from the host). */
export async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function toAuthError(res: Response, data: any, fallback: string): AuthError {
  const serverMsg: string | undefined = typeof data?.error === "string" ? data.error : undefined;
  if (res.status >= 500) {
    return new AuthError(serverMsg && res.status === 503 ? serverMsg : "Something went wrong on our side. Please try again in a moment.", res.status);
  }
  if (res.status === 429) {
    return new AuthError(serverMsg || "Too many attempts. Please wait a few minutes and try again.", 429);
  }
  if (serverMsg && /^Invalid credentials/.test(serverMsg)) {
    return new AuthError(serverMsg.replace(/^Invalid credentials\.?/, "Incorrect email or password."), res.status);
  }
  return new AuthError(serverMsg || fallback, res.status, typeof data?.code === "string" ? data.code : undefined, data);
}

/** Firebase SDK errors become AuthErrors with a readable message; everything else passes through. */
function fromFirebase(err: unknown): unknown {
  if (err instanceof AuthError) return err;
  const code = firebaseErrorCode(err);
  return code ? new AuthError(firebaseErrorMessage(err), undefined, code) : new AuthError(NETWORK_ERROR_MESSAGE);
}

const linkPending = (email: string, message: string): VerificationPending => ({ email, message, method: "link", token: "" });

/**
 * Proof from the server that this browser knew an existing account's password, needed once to
 * connect a Firebase sign-in to that account. Kept for the session (it survives a reload while the
 * user goes to click the email link); the server limits it to 24 hours.
 */
const LINK_TOKEN_KEY = "imposer_firebase_link";
const readLinkToken = (): string | undefined => {
  try { return sessionStorage.getItem(LINK_TOKEN_KEY) || undefined; } catch { return undefined; }
};
const writeLinkToken = (token: string | null) => {
  try {
    if (token) sessionStorage.setItem(LINK_TOKEN_KEY, token);
    else sessionStorage.removeItem(LINK_TOKEN_KEY);
  } catch {
    /* storage unavailable: the user can log in with the password again */
  }
};

async function postJson(url: string, body: unknown, fallback: string): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new AuthError(NETWORK_ERROR_MESSAGE);
  }
  const data = await readJson(res);
  if (!res.ok) throw toAuthError(res, data, fallback);
  return data;
}

function readStoredSession(): Session | null {
  try {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) {
      // A cached user without a token is a half-session from an older build: drop it.
      localStorage.removeItem(USER_KEY);
      return null;
    }
    const rawUser = localStorage.getItem(USER_KEY);
    return { token, user: rawUser ? JSON.parse(rawUser) : null };
  } catch {
    return null;
  }
}

function persistSession(session: Session | null) {
  try {
    if (session) {
      localStorage.setItem(TOKEN_KEY, session.token);
      if (session.user) localStorage.setItem(USER_KEY, JSON.stringify(session.user));
    } else {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
    }
  } catch {
    // Storage can be unavailable (private mode, quota); the in-memory session still works.
  }
}

/** Server messages that mean "this token is no longer valid", as opposed to an ordinary 403. */
const SESSION_REJECTION = /Invalid or Expired Token|Missing Token|User not found|Account suspended|verify your email/i;

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const toast = useToast();
  const [session, setSessionState] = useState<Session | null>(readStoredSession);
  const [isLoading, setIsLoading] = useState<boolean>(() => !!readStoredSession());
  const [authModal, setAuthModal] = useState<AuthModalState>({ open: false, mode: "login", nonce: 0 });

  // Refs give async callbacks (authFetch, resumed actions) the latest values without re-creating them.
  const tokenRef = useRef<string | null>(session?.token ?? null);
  const pendingActionRef = useRef<(() => void) | null>(null);
  const resumeActionRef = useRef<(() => void) | null>(null);

  const setSession = useCallback((next: Session | null | ((prev: Session | null) => Session | null)) => {
    setSessionState(prev => {
      const value = typeof next === "function" ? next(prev) : next;
      tokenRef.current = value?.token ?? null;
      persistSession(value);
      return value;
    });
  }, []);

  const clearSession = useCallback(() => {
    setSession(null);
    try {
      localStorage.removeItem(LEGACY_PLAN_KEY);
    } catch {
      /* ignore */
    }
    try {
      googleLogout();
    } catch {
      /* Google script may not be loaded */
    }
    void firebaseSignOut();
  }, [setSession]);

  const openAuthModal = useCallback((options: OpenAuthModalOptions = {}) => {
    pendingActionRef.current = options.onSuccess ?? null;
    setAuthModal(prev => ({
      open: true,
      mode: options.mode ?? "login",
      reason: options.reason,
      resetToken: undefined,
      nonce: prev.nonce + 1,
    }));
  }, []);

  const closeAuthModal = useCallback(() => {
    pendingActionRef.current = null; // the user dismissed it: don't resume anything later
    setAuthModal(prev => ({ ...prev, open: false }));
  }, []);

  const confirmingRef = useRef<Promise<void> | null>(null);

  // An endpoint rejected our token. Confirm with /api/auth/me before ending the session,
  // so one misbehaving endpoint can't log the user out (and concurrent rejections share one check).
  const expireSession = useCallback((token: string) => {
    if (confirmingRef.current) return;
    confirmingRef.current = fetch("/api/auth/me", { headers: { Authorization: `Bearer ${token}` } })
      .then(res => {
        if (token !== tokenRef.current) return;
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          clearSession();
          toast.info("Your session has expired. Please log in again.");
          openAuthModal({ reason: "Your session has expired. Please log in again." });
        }
      })
      .catch(() => { /* offline: keep the session */ })
      .finally(() => { confirmingRef.current = null; });
  }, [clearSession, openAuthModal, toast]);

  const authFetch = useCallback(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const token = tokenRef.current;
    const headers = new Headers(init.headers);
    if (token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
    const res = await fetch(input, { ...init, headers });
    if (token && token === tokenRef.current && (res.status === 401 || res.status === 403)) {
      const data = await readJson(res.clone());
      if (typeof data?.error === "string" && SESSION_REJECTION.test(data.error)) expireSession(token);
    }
    return res;
  }, [expireSession]);

  const completeAuth = useCallback((token: string, user: AuthUser, message: string) => {
    try {
      localStorage.removeItem(LEGACY_PLAN_KEY);
    } catch {
      /* ignore */
    }
    resumeActionRef.current = pendingActionRef.current;
    pendingActionRef.current = null;
    setSession({ token, user });
    setIsLoading(false);
    setAuthModal(prev => ({ ...prev, open: false }));
    toast.success(message);
  }, [setSession, toast]);

  // Resume the action the user was attempting, after the new session has rendered.
  useEffect(() => {
    if (session?.user && resumeActionRef.current) {
      const action = resumeActionRef.current;
      resumeActionRef.current = null;
      action();
    }
  }, [session]);

  const firstName = (user: AuthUser) => (user.full_name || user.username || "").split(" ")[0];

  // Name typed at sign-up, sent along when the verified Firebase account is first exchanged.
  const signUpNameRef = useRef("");

  /** Exchange a verified Firebase ID token for this app's session. */
  const exchangeFirebaseToken = useCallback(async (idToken: string, greeting: (name: string) => string) => {
    const data = await postJson("/api/auth/firebase", { id_token: idToken, name: signUpNameRef.current, link_token: readLinkToken() }, "Login failed. Please try again.");
    signUpNameRef.current = "";
    writeLinkToken(null);
    void firebaseSignOut(); // our own token is the session from here on
    completeAuth(data.token, data.user, greeting(firstName(data.user)));
  }, [completeAuth]);

  const legacyLogin = useCallback(async (email: string, password: string) => {
    try {
      const data = await postJson("/api/auth/login", { email, password }, "Login failed. Please try again.");
      const name = firstName(data.user);
      completeAuth(data.token, data.user, name ? `Welcome back, ${name}!` : "Welcome back!");
    } catch (err) {
      if (err instanceof AuthError && err.code === "EMAIL_NOT_VERIFIED") {
        const pending: VerificationPending = {
          email: err.data?.email || email, message: err.message, method: "code", token: err.data?.verification_token || "", devCode: err.data?.dev_code,
        };
        throw new AuthError(err.message, err.status, err.code, pending);
      }
      if (err instanceof AuthError && err.code === "FIREBASE_MIGRATION_REQUIRED") {
        // An account from before email verification, password just confirmed by the server, which
        // also sent proof of that (link token). Create its Firebase twin with the same password and
        // send the verification link; the proof lets the verified sign-in connect to this account.
        if (typeof err.data?.link_token === "string") writeLinkToken(err.data.link_token);
        try {
          await firebaseSignUp(email, password, "");
        } catch (fbErr) {
          if (firebaseErrorCode(fbErr) !== "auth/email-already-in-use") throw fromFirebase(fbErr);
          // A Firebase sign-in already exists for this email. If it has this same password, use it.
          let result: Awaited<ReturnType<typeof firebaseSignIn>>;
          try {
            result = await firebaseSignIn(email, password);
          } catch (signInErr) {
            if (isFirebaseCredentialError(signInErr)) {
              throw new AuthError("This email has a newer sign-in with a different password. Use \"Forgot your password?\" to reset it, then log in.");
            }
            throw fromFirebase(signInErr);
          }
          if (result.verified) {
            await exchangeFirebaseToken(result.idToken, name => (name ? `Welcome back, ${name}!` : "Welcome back!"));
            return;
          }
        }
        throw new AuthError("Please verify your email first.", 403, "EMAIL_NOT_VERIFIED",
          linkPending(email, `Please verify your email first. We sent a verification link to ${email}.`));
      }
      throw err;
    }
  }, [completeAuth, exchangeFirebaseToken]);

  const login = useCallback(async (email: string, password: string) => {
    if (!FIREBASE_ENABLED) return legacyLogin(email, password);
    let result: Awaited<ReturnType<typeof firebaseSignIn>>;
    try {
      result = await firebaseSignIn(email, password);
    } catch (err) {
      if (!isFirebaseCredentialError(err)) throw fromFirebase(err);
      // Not a Firebase account (or wrong password): accounts made before Firebase still sign in here.
      try {
        return await legacyLogin(email, password);
      } catch (legacyErr) {
        if (legacyErr instanceof AuthError && legacyErr.status === 400) throw new AuthError("Incorrect email or password.", 400);
        throw legacyErr;
      }
    }
    if (!result.verified) {
      throw new AuthError("Please verify your email first.", 403, "EMAIL_NOT_VERIFIED",
        linkPending(email, `Please verify your email first. We sent a new verification link to ${email}.`));
    }
    try {
      await exchangeFirebaseToken(result.idToken, name => (name ? `Welcome back, ${name}!` : "Welcome back!"));
    } catch (err) {
      if (!(err instanceof AuthError && err.code === "LINK_REQUIRED")) throw err;
      // The email belongs to an account made outside Firebase. If this is also that account's
      // password, the server logs in (or issues the proof to connect it); otherwise explain.
      try {
        await legacyLogin(email, password);
      } catch (legacyErr) {
        if (legacyErr instanceof AuthError && legacyErr.status === 400) throw err;
        throw legacyErr;
      }
    }
  }, [legacyLogin, exchangeFirebaseToken]);

  // Sign-up never starts a session: the emailed code must be confirmed first.
  const register = useCallback(async (name: string, email: string, password: string): Promise<VerificationPending> => {
    if (FIREBASE_ENABLED) {
      // Catch typos like "gmial.con" before creating anything; the link itself proves ownership.
      await postJson("/api/auth/check-email", { email }, "Please enter a valid email address.");
      try {
        await firebaseSignUp(email, password, name);
      } catch (err) {
        throw fromFirebase(err);
      }
      signUpNameRef.current = name;
      return linkPending(email, `We sent a verification link to ${email}.`);
    }
    const data = await postJson("/api/auth/register", { name, email, password }, "Sign-up failed. Please try again.");
    return {
      email: data.email || email,
      message: data.message || `We sent a 6-digit code to ${email}.`,
      method: "code",
      token: data.verification_token || "",
      devCode: data.dev_code,
    };
  }, []);

  const completeLinkVerification = useCallback(async () => {
    let idToken: string | null;
    try {
      idToken = await firebaseVerifiedToken();
    } catch (err) {
      throw fromFirebase(err);
    }
    if (!idToken) return false;
    await exchangeFirebaseToken(idToken, name => (name ? `Email verified. Welcome, ${name}!` : "Email verified. Welcome to DuplexPro!"));
    return true;
  }, [exchangeFirebaseToken]);

  const resendVerificationLink = useCallback(async () => {
    try {
      await firebaseResendVerification();
    } catch (err) {
      throw fromFirebase(err);
    }
  }, []);

  const verifyEmail = useCallback(async (email: string, code: string, token: string) => {
    const data = await postJson("/api/auth/verify-email", { email, code, verification_token: token }, "Couldn't verify the code. Please try again.");
    const name = firstName(data.user);
    completeAuth(data.token, data.user, name ? `Email verified. Welcome, ${name}!` : "Email verified. Welcome to DuplexPro!");
  }, [completeAuth]);

  const resendVerification = useCallback(async (email: string, token: string) => {
    const data = await postJson("/api/auth/resend-verification", { email, verification_token: token }, "Couldn't resend the code. Please try again.");
    return { message: data.message || "A new code is on its way.", devCode: data.dev_code as string | undefined, token: data.verification_token || token };
  }, []);

  const loginWithGoogle = useCallback(async (credential: string) => {
    const data = await postJson("/api/auth/google", { credential }, "Google sign-in failed. Please try again.");
    const name = firstName(data.user);
    completeAuth(data.token, data.user, name ? `Signed in with Google. Welcome, ${name}!` : "Signed in with Google.");
  }, [completeAuth]);

  const requestPasswordReset = useCallback(async (email: string) => {
    if (FIREBASE_ENABLED) {
      try {
        await firebaseSendPasswordReset(email);
      } catch (err) {
        throw fromFirebase(err);
      }
      return {
        message: "If an account exists for that email, we've sent a reset link. Open it, choose a new password, then log in here. "
          + "No email after a few minutes? Accounts made before email links can't be reset this way: log in with Google, or contact support.",
      };
    }
    const data = await postJson("/api/auth/forgot-password", { email }, "Couldn't send the reset link. Please try again.");
    return {
      message: data.message || "If that email is registered, a reset link has been sent.",
      devResetToken: data.dev_reset_token as string | undefined,
    };
  }, []);

  const resetPassword = useCallback(async (token: string, newPassword: string) => {
    const data = await postJson("/api/auth/reset-password", { token, new_password: newPassword }, "Couldn't reset your password. Please try again.");
    return data.message || "Password reset. You can now log in.";
  }, []);

  const logout = useCallback((options: { silent?: boolean } = {}) => {
    clearSession();
    if (!options.silent) toast.info("You've been logged out.");
  }, [clearSession, toast]);

  const logoutOtherDevices = useCallback(async () => {
    let res: Response;
    try {
      res = await authFetch("/api/auth/logout-all", { method: "POST" });
    } catch {
      throw new AuthError(NETWORK_ERROR_MESSAGE);
    }
    const data = await readJson(res);
    if (!res.ok || typeof data?.token !== "string") throw toAuthError(res, data, "Couldn't sign out other devices.");
    setSession(prev => (prev ? { ...prev, token: data.token } : prev));
    toast.success("Signed out of all other devices.");
  }, [authFetch, setSession, toast]);

  const refreshUser = useCallback(async () => {
    if (!tokenRef.current) return;
    try {
      const res = await authFetch("/api/auth/me");
      if (res.ok) {
        const user = await readJson(res);
        const token = tokenRef.current;
        if (token && user?.user_id) setSession(prev => (prev && prev.token === token ? { token, user } : prev));
      }
    } catch (err) {
      console.warn("Could not refresh user profile", err);
    }
  }, [authFetch, setSession]);

  const updateUser = useCallback((patch: Partial<AuthUser>) => {
    setSession(prev => (prev && prev.user ? { ...prev, user: { ...prev.user, ...patch } } : prev));
  }, [setSession]);

  // Verify a stored session once on page load (expired token, deleted or banned account).
  useEffect(() => {
    const token = tokenRef.current;
    if (!token) {
      setIsLoading(false);
      return;
    }
    const controller = new AbortController();
    fetch("/api/auth/me", { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
      .then(async res => {
        if (token !== tokenRef.current) return; // user logged out/in meanwhile
        if (res.ok) {
          const user = await readJson(res);
          if (user?.user_id || user?.email) setSession({ token, user });
        } else if (res.status === 401 || res.status === 403 || res.status === 404) {
          clearSession();
        }
        // 5xx: keep the cached session; the server may just be waking up.
      })
      .catch(err => {
        if (err?.name !== "AbortError") console.warn("Session check failed; keeping cached session", err);
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsLoading(false);
      });
    return () => controller.abort();
  }, [clearSession, setSession]);

  // Keep tabs in sync: logging out (or in) in one tab updates the others.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== TOKEN_KEY && e.key !== null) return;
      const stored = readStoredSession();
      setSessionState(stored);
      tokenRef.current = stored?.token ?? null;
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Other components announce credit changes (e.g. voucher redemption).
  useEffect(() => {
    const onCredits = () => { void refreshUser(); };
    window.addEventListener("credits_updated", onCredits);
    return () => window.removeEventListener("credits_updated", onCredits);
  }, [refreshUser]);

  // Password reset links land on /?reset_token=...
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const resetToken = params.get("reset_token");
    if (!resetToken) return;
    params.delete("reset_token");
    const query = params.toString();
    window.history.replaceState(null, "", window.location.pathname + (query ? `?${query}` : "") + window.location.hash);
    pendingActionRef.current = null;
    setAuthModal(prev => ({ open: true, mode: "reset-password", resetToken, nonce: prev.nonce + 1 }));
  }, []);

  const user = session?.user ?? null;
  const isAuthenticated = !!session?.token && !!user;
  const roleSlug = user?.role?.role_slug;

  const value = useMemo<AuthContextValue>(() => ({
    user: isAuthenticated ? user : null,
    token: session?.token ?? null,
    isAuthenticated,
    isLoading,
    tier: isAuthenticated ? user?.subscription_id || "free" : null,
    isAdmin: isAuthenticated && (roleSlug === "admin" || roleSlug === "superadmin"),
    login,
    register,
    verifyEmail,
    resendVerification,
    completeLinkVerification,
    resendVerificationLink,
    usesEmailLinks: FIREBASE_ENABLED,
    loginWithGoogle,
    requestPasswordReset,
    resetPassword,
    logout,
    logoutOtherDevices,
    refreshUser,
    updateUser,
    authFetch,
    authModal,
    openAuthModal,
    closeAuthModal,
  }), [session, user, isAuthenticated, isLoading, roleSlug, login, register, verifyEmail, resendVerification, completeLinkVerification, resendVerificationLink, loginWithGoogle, requestPasswordReset,
    resetPassword, logout, logoutOtherDevices, refreshUser, updateUser, authFetch, authModal, openAuthModal, closeAuthModal]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
