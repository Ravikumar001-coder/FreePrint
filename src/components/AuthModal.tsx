import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Mail, MailCheck, Lock, User, Loader2, X, AlertCircle, CheckCircle2, Eye, EyeOff, KeyRound, ShieldCheck } from "lucide-react";
import { GoogleLogin } from "@react-oauth/google";
import { useAuth, AuthMode, AuthError, NETWORK_ERROR_MESSAGE, VerificationPending } from "../auth/AuthContext";
import { GOOGLE_ENABLED } from "../auth/config";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MIN_PASSWORD = 8;
const RESEND_COOLDOWN_S = 60;
/** While the "check your inbox" step is open, look for the clicked link this often, for this long. */
const LINK_POLL_MS = 5000;
const LINK_POLL_FOR_MS = 15 * 60 * 1000;

type FieldName = "name" | "email" | "password" | "resetToken" | "code";
type FieldErrors = Partial<Record<FieldName, string>>;

const PASSWORD_RULES: { test: (pw: string) => boolean; label: string }[] = [
  { test: pw => pw.length >= MIN_PASSWORD, label: "8+ characters" },
  { test: pw => /[A-Z]/.test(pw), label: "an uppercase letter" },
  { test: pw => /[0-9]/.test(pw), label: "a number" },
  { test: pw => /[^A-Za-z0-9]/.test(pw), label: "a symbol" },
];

const COPY: Record<AuthMode, { title: string; subtitle: string; submit: string }> = {
  login: { title: "Welcome Back", subtitle: "Log in to continue your printing tasks.", submit: "Log In" },
  register: { title: "Create Account", subtitle: "Register to unlock free PDF processing.", submit: "Sign Up" },
  "verify-email": { title: "Verify Your Email", subtitle: "Enter the 6-digit code we emailed you.", submit: "Verify Email" },
  "check-inbox": { title: "Check Your Inbox", subtitle: "Click the verification link we emailed you, then come back here.", submit: "I've Verified My Email" },
  "forgot-password": { title: "Reset Password", subtitle: "Enter your email and we'll send you a link to choose a new password.", submit: "Send Reset Link" },
  "reset-password": { title: "Set New Password", subtitle: "Enter the reset code from your email and choose a new password.", submit: "Update Password" },
};

function validate(mode: AuthMode, v: { name: string; email: string; password: string; resetToken: string; code: string }): FieldErrors {
  const errors: FieldErrors = {};
  if (mode === "check-inbox") return errors;
  if (mode === "verify-email") {
    if (!/^\d{6}$/.test(v.code)) errors.code = "Enter the 6-digit code from your email.";
    return errors;
  }
  if (mode === "register" && v.name.trim().length < 2) errors.name = "Please enter your full name.";
  if (mode !== "reset-password") {
    if (!v.email.trim()) errors.email = "Email is required.";
    else if (!EMAIL_RE.test(v.email.trim())) errors.email = "Enter a valid email address, like name@example.com.";
  }
  if (mode === "login") {
    if (!v.password) errors.password = "Password is required.";
    else if (v.password.length < MIN_PASSWORD) errors.password = `Password must be at least ${MIN_PASSWORD} characters.`;
  }
  if (mode === "register" || mode === "reset-password") {
    const missing = PASSWORD_RULES.filter(r => !r.test(v.password)).map(r => r.label);
    if (!v.password) errors.password = "Password is required.";
    else if (missing.length) errors.password = `Password needs ${missing.join(", ")}.`;
  }
  if (mode === "reset-password" && !v.resetToken.trim()) errors.resetToken = "Enter the reset code from your email.";
  return errors;
}

function strengthOf(pw: string) {
  const score = PASSWORD_RULES.filter(r => r.test(pw)).length * 25;
  if (score === 0) return { score, label: "None", color: "bg-gray-200" };
  if (score <= 50) return { score, label: "Weak", color: "bg-rose-500" };
  if (score <= 75) return { score, label: "Medium", color: "bg-amber-400" };
  return { score, label: "Strong", color: "bg-emerald-500" };
}

const messageOf = (err: unknown) =>
  err instanceof AuthError ? err.message : err instanceof TypeError ? NETWORK_ERROR_MESSAGE : "Something went wrong. Please try again.";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])';

export default function AuthModal() {
  const { authModal } = useAuth();
  if (!authModal.open) return null;
  // Keyed by nonce so every open starts from a clean form.
  return <AuthDialog key={authModal.nonce} />;
}

function AuthDialog() {
  const {
    authModal, closeAuthModal, login, register, verifyEmail, resendVerification, completeLinkVerification, resendVerificationLink,
    usesEmailLinks, loginWithGoogle, requestPasswordReset, resetPassword,
  } = useAuth();
  const ids = useId();
  const [mode, setMode] = useState<AuthMode>(authModal.mode);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [resetToken, setResetToken] = useState(authModal.resetToken ?? "");
  const [showPassword, setShowPassword] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<"form" | "google" | "resend" | null>(null);
  const [googleWidth, setGoogleWidth] = useState(320);
  const [code, setCode] = useState("");
  const [verifyEmailAddr, setVerifyEmailAddr] = useState("");
  const [verifyToken, setVerifyToken] = useState("");
  const [resendIn, setResendIn] = useState(0);

  const dialogRef = useRef<HTMLDivElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  /** A link check (automatic or the button) is in flight; never run two at once. */
  const checkingLinkRef = useRef(false);
  const googleBoxRef = useRef<HTMLDivElement>(null);
  const fieldRefs = {
    name: useRef<HTMLInputElement>(null),
    email: useRef<HTMLInputElement>(null),
    password: useRef<HTMLInputElement>(null),
    resetToken: useRef<HTMLInputElement>(null),
    code: useRef<HTMLInputElement>(null),
  };
  const busy = submitting !== null;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const copy = COPY[mode];

  const requestClose = () => {
    if (!busyRef.current) closeAuthModal();
  };
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  // Escape to close, focus trap, scroll lock, focus restore.
  useEffect(() => {
    const dialog = dialogRef.current;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(dialog?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).filter(el => el.getClientRects().length > 0);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        requestCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    // Catches focus escaping through the Google iframe, which keydown can't see.
    const onFocusIn = (e: FocusEvent) => {
      if (dialog && e.target instanceof Node && !dialog.contains(e.target)) focusables()[0]?.focus();
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      document.body.style.overflow = prevOverflow;
      previouslyFocused?.focus?.();
    };
  }, []);

  // Auto-focus the first field whenever the form changes.
  useEffect(() => {
    const target = mode === "register" ? fieldRefs.name
      : mode === "verify-email" ? fieldRefs.code
      : mode === "check-inbox" ? submitRef
      : mode === "reset-password" ? (resetToken ? fieldRefs.password : fieldRefs.resetToken)
      : fieldRefs.email;
    target.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  // The Google button needs a pixel width (it ignores "100%").
  useLayoutEffect(() => {
    const box = googleBoxRef.current;
    if (!box) return;
    const measure = () => setGoogleWidth(Math.max(200, Math.min(400, Math.floor(box.clientWidth))));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [mode]);

  const values = { name, email, password, resetToken, code };

  // After the first submit, keep field errors live as the user types.
  useEffect(() => {
    if (submitAttempted) setFieldErrors(validate(mode, values));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, email, password, resetToken, code, submitAttempted, mode]);

  // Countdown for the "Resend code" button.
  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn(s => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  // Check-inbox step: notice the clicked link without the user having to press anything.
  const completeLinkRef = useRef(completeLinkVerification);
  completeLinkRef.current = completeLinkVerification;
  useEffect(() => {
    if (mode !== "check-inbox") return;
    const started = Date.now();
    const id = setInterval(async () => {
      if (busyRef.current || checkingLinkRef.current || Date.now() - started > LINK_POLL_FOR_MS) return;
      checkingLinkRef.current = true;
      try {
        await completeLinkRef.current(); // closes the modal once verified
      } catch {
        /* the button shows errors; keep waiting quietly */
      } finally {
        checkingLinkRef.current = false;
      }
    }, LINK_POLL_MS);
    return () => clearInterval(id);
  }, [mode]);

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setCode("");
    setPassword("");
    setShowPassword(false);
    setSubmitAttempted(false);
    setFieldErrors({});
    setFormError(null);
    setNotice(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFormError(null);
    setNotice(null);
    setSubmitAttempted(true);
    const errors = validate(mode, values);
    setFieldErrors(errors);
    const firstInvalid = (["name", "email", "code", "resetToken", "password"] as FieldName[]).find(f => errors[f]);
    if (firstInvalid) {
      fieldRefs[firstInvalid].current?.focus();
      return;
    }

    setSubmitting("form");
    const cleanEmail = email.trim().toLowerCase();
    try {
      if (mode === "login") {
        await login(cleanEmail, password);
      } else if (mode === "register") {
        startVerification(await register(name.trim(), cleanEmail, password));
      } else if (mode === "verify-email") {
        await verifyEmail(verifyEmailAddr, code, verifyToken);
      } else if (mode === "check-inbox") {
        if (checkingLinkRef.current) return; // an automatic check is already finishing
        checkingLinkRef.current = true;
        try {
          if (!(await completeLinkVerification())) {
            setFormError("Not verified yet. Open the link in the email we sent you, then press the button again.");
          }
        } finally {
          checkingLinkRef.current = false;
        }
      } else if (mode === "forgot-password") {
        const result = await requestPasswordReset(cleanEmail);
        if (result.devResetToken) {
          // Development servers return the token directly because no email is sent.
          switchMode("reset-password");
          setResetToken(result.devResetToken);
          setNotice("Development mode: no email was sent, so the reset code has been filled in for you.");
        } else {
          setNotice(result.message);
        }
      } else {
        const message = await resetPassword(resetToken.trim(), password);
        switchMode("login");
        setResetToken("");
        setNotice(message);
      }
    } catch (err) {
      if (err instanceof AuthError && err.code === "EMAIL_NOT_VERIFIED") {
        startVerification(err.data as VerificationPending);
        return;
      }
      if (mode === "check-inbox" && err instanceof AuthError && err.code === "auth/no-current-user") {
        // The in-memory Firebase sign-in is gone (it never survives a reload): log in to finish.
        switchMode("login");
        setEmail(verifyEmailAddr);
        setFormError("Please log in to finish verifying your email.");
        return;
      }
      setFormError(messageOf(err));
      if (mode === "login") {
        setPassword("");
        fieldRefs.password.current?.focus();
      } else if (mode === "verify-email") {
        setCode("");
        fieldRefs.code.current?.focus();
      }
    } finally {
      setSubmitting(null);
    }
  };

  // Move to the code step (after sign-up, or a login to an unverified account).
  const startVerification = (pending: VerificationPending) => {
    if (pending.method === "link") {
      switchMode("check-inbox");
      setVerifyEmailAddr(pending.email);
      setResendIn(RESEND_COOLDOWN_S);
      setNotice(`${pending.message} It can take a minute; check your spam folder too. This window continues by itself once you've clicked the link.`);
      return;
    }
    switchMode("verify-email");
    setVerifyEmailAddr(pending.email);
    setVerifyToken(pending.token);
    setResendIn(RESEND_COOLDOWN_S);
    if (pending.devCode) {
      setCode(pending.devCode);
      setNotice("Development mode: no email was sent, so the code has been filled in for you.");
    } else {
      setNotice(`${pending.message} It can take a minute; check your spam folder too.`);
    }
  };

  const handleResend = async () => {
    if (busy || resendIn > 0) return;
    setFormError(null);
    setNotice(null);
    setSubmitting("resend");
    try {
      if (mode === "check-inbox") {
        await resendVerificationLink();
        setResendIn(RESEND_COOLDOWN_S);
        setNotice(`A new verification link is on its way to ${verifyEmailAddr}.`);
        return;
      }
      const result = await resendVerification(verifyEmailAddr, verifyToken);
      setVerifyToken(result.token);
      setResendIn(RESEND_COOLDOWN_S);
      if (result.devCode) {
        setCode(result.devCode);
        setNotice("Development mode: new code filled in.");
      } else {
        setNotice(`A new code is on its way to ${verifyEmailAddr}.`);
      }
      fieldRefs.code.current?.focus();
    } catch (err) {
      setFormError(messageOf(err));
    } finally {
      setSubmitting(null);
    }
  };

  const handleGoogleSuccess = async (credential?: string) => {
    setFormError(null);
    setNotice(null);
    if (!credential) {
      setFormError("Google didn't return a sign-in credential. Please try again.");
      return;
    }
    setSubmitting("google");
    try {
      await loginWithGoogle(credential);
    } catch (err) {
      setFormError(messageOf(err));
    } finally {
      setSubmitting(null);
    }
  };

  const strength = strengthOf(password);
  const showStrength = (mode === "register" || mode === "reset-password") && password.length > 0;
  const titleId = `${ids}-title`;
  const descId = `${ids}-desc`;
  const errId = (f: FieldName) => `${ids}-${f}-error`;

  const inputClass = (f: FieldName, extra = "") =>
    `w-full pl-10 ${extra || "pr-3"} py-2 bg-slate-50 border rounded-xl text-sm focus:outline-none focus:ring-2 disabled:opacity-60 ${
      fieldErrors[f] ? "border-red-300 focus:ring-red-400" : "border-slate-200 focus:ring-indigo-500"
    }`;

  const fieldError = (f: FieldName) =>
    fieldErrors[f] ? (
      <p id={errId(f)} className="mt-1 text-[11px] text-red-600 font-medium flex items-center gap-1">
        <AlertCircle size={11} className="shrink-0" />
        {fieldErrors[f]}
      </p>
    ) : null;

  const a11y = (f: FieldName) => ({
    "aria-invalid": !!fieldErrors[f] || undefined,
    "aria-describedby": fieldErrors[f] ? errId(f) : undefined,
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-4 animate-fade-in"
      onMouseDown={e => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[calc(100vh-2rem)] overflow-y-auto relative animate-modal-in"
      >
        <button
          type="button"
          onClick={requestClose}
          disabled={busy}
          aria-label="Close"
          className="absolute top-4 right-4 p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
        >
          <X size={20} />
        </button>

        <div className="p-6 sm:p-8">
          <h2 id={titleId} className="text-2xl font-bold text-slate-800 mb-1 pr-8">{copy.title}</h2>
          <p id={descId} className="text-sm text-slate-500 mb-6">
            {mode === "login" && authModal.reason ? authModal.reason
              : mode === "verify-email" && verifyEmailAddr ? <>Enter the 6-digit code we emailed to <b className="text-slate-700 break-all">{verifyEmailAddr}</b>.</>
              : mode === "check-inbox" && verifyEmailAddr ? <>Click the verification link we emailed to <b className="text-slate-700 break-all">{verifyEmailAddr}</b>, then come back here.</>
              : copy.subtitle}
          </p>

          {formError && (
            <div role="alert" className="mb-4 p-3 bg-red-50 text-red-700 text-xs rounded-lg border border-red-100 flex items-start gap-2">
              <AlertCircle size={14} className="shrink-0 mt-0.5" />
              <span>{formError}</span>
            </div>
          )}

          {notice && (
            <div role="status" className="mb-4 p-3 bg-emerald-50 text-emerald-700 text-xs rounded-lg border border-emerald-100 flex items-start gap-2">
              <CheckCircle2 size={14} className="shrink-0 mt-0.5" />
              <span>{notice}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-4">
            {mode === "check-inbox" && (
              <div className="flex flex-col items-center gap-2 py-2 text-center" aria-hidden="true">
                <div className="w-14 h-14 rounded-full bg-indigo-50 flex items-center justify-center">
                  <MailCheck size={28} className="text-indigo-600" />
                </div>
                <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
                  <Loader2 size={11} className="animate-spin" /> Waiting for you to click the link…
                </p>
              </div>
            )}

            {mode === "register" && (
              <div>
                <label htmlFor={`${ids}-name`} className="sr-only">Full name</label>
                <div className="relative">
                  <User size={16} className="absolute left-3 top-3 text-slate-400 pointer-events-none" />
                  <input
                    ref={fieldRefs.name}
                    id={`${ids}-name`}
                    type="text"
                    autoComplete="name"
                    placeholder="Full Name"
                    className={inputClass("name")}
                    value={name}
                    onChange={e => setName(e.target.value)}
                    disabled={busy}
                    {...a11y("name")}
                  />
                </div>
                {fieldError("name")}
              </div>
            )}

            {mode === "verify-email" && (
              <div>
                <label htmlFor={`${ids}-code`} className="sr-only">Verification code</label>
                <div className="relative">
                  <ShieldCheck size={16} className="absolute left-3 top-3 text-slate-400 pointer-events-none" />
                  <input
                    ref={fieldRefs.code}
                    id={`${ids}-code`}
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    placeholder="6-digit code"
                    className={`${inputClass("code")} font-mono tracking-[0.4em] text-base`}
                    value={code}
                    onChange={e => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                    disabled={busy}
                    {...a11y("code")}
                  />
                </div>
                {fieldError("code")}
              </div>
            )}

            {mode !== "reset-password" && mode !== "verify-email" && mode !== "check-inbox" && (
              <div>
                <label htmlFor={`${ids}-email`} className="sr-only">Email address</label>
                <div className="relative">
                  <Mail size={16} className="absolute left-3 top-3 text-slate-400 pointer-events-none" />
                  <input
                    ref={fieldRefs.email}
                    id={`${ids}-email`}
                    type="email"
                    inputMode="email"
                    autoComplete="email"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="Email Address"
                    className={inputClass("email")}
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    disabled={busy}
                    {...a11y("email")}
                  />
                </div>
                {fieldError("email")}
              </div>
            )}

            {mode === "reset-password" && (
              <div>
                <label htmlFor={`${ids}-token`} className="sr-only">Reset code</label>
                <div className="relative">
                  <KeyRound size={16} className="absolute left-3 top-3 text-slate-400 pointer-events-none" />
                  <input
                    ref={fieldRefs.resetToken}
                    id={`${ids}-token`}
                    type="text"
                    autoComplete="one-time-code"
                    spellCheck={false}
                    placeholder="Reset Code"
                    className={`${inputClass("resetToken")} font-mono`}
                    value={resetToken}
                    onChange={e => setResetToken(e.target.value)}
                    disabled={busy}
                    {...a11y("resetToken")}
                  />
                </div>
                {fieldError("resetToken")}
              </div>
            )}

            {mode !== "forgot-password" && mode !== "verify-email" && mode !== "check-inbox" && (
              <div>
                <label htmlFor={`${ids}-password`} className="sr-only">{mode === "reset-password" ? "New password" : "Password"}</label>
                <div className="relative">
                  <Lock size={16} className="absolute left-3 top-3 text-slate-400 pointer-events-none" />
                  <input
                    ref={fieldRefs.password}
                    id={`${ids}-password`}
                    type={showPassword ? "text" : "password"}
                    autoComplete={mode === "login" ? "current-password" : "new-password"}
                    placeholder={mode === "reset-password" ? "New Password" : "Password"}
                    className={inputClass("password", "pr-10")}
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    disabled={busy}
                    {...a11y("password")}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(s => !s)}
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    aria-pressed={showPassword}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                {fieldError("password")}
                {showStrength && (
                  <div className="mt-2 flex flex-col gap-1">
                    <div className="flex gap-1 h-1.5 w-full" aria-hidden="true">
                      {[0, 25, 50, 75].map((threshold, i) => (
                        <div
                          key={threshold}
                          className={`flex-1 ${i === 0 ? "rounded-l-full" : ""} ${i === 3 ? "rounded-r-full" : ""} ${
                            strength.score > threshold ? strength.color : "bg-gray-200"
                          }`}
                        />
                      ))}
                    </div>
                    <span className="text-[10px] text-gray-500 font-medium">
                      Password Strength: {strength.label} (Requires 8+ chars, uppercase, number, symbol)
                    </span>
                  </div>
                )}
              </div>
            )}

            {mode === "login" && (
              <div className="-mt-2 text-right">
                <button
                  type="button"
                  className="text-xs text-indigo-600 font-medium hover:underline cursor-pointer"
                  onClick={() => switchMode("forgot-password")}
                  disabled={busy}
                >
                  Forgot your password?
                </button>
              </div>
            )}

            <button
              ref={submitRef}
              type="submit"
              disabled={busy}
              aria-busy={submitting === "form"}
              className="w-full bg-indigo-600 text-white rounded-xl py-2.5 font-bold text-sm hover:bg-indigo-700 disabled:opacity-70 disabled:cursor-not-allowed flex items-center justify-center gap-2 transition-all cursor-pointer"
            >
              {submitting === "form" && <Loader2 size={16} className="animate-spin" />}
              {submitting === "form" ? (mode === "forgot-password" ? "Sending…" : mode === "reset-password" ? "Updating…" : mode === "register" ? "Creating account…" : mode === "verify-email" ? "Verifying…" : mode === "check-inbox" ? "Checking…" : "Logging in…") : copy.submit}
            </button>
          </form>

          {(mode === "verify-email" || mode === "check-inbox") && (
            <div className="mt-3 text-center text-xs text-slate-500">
              Didn't get it?{" "}
              <button
                type="button"
                className="text-indigo-600 font-semibold hover:underline disabled:text-slate-400 disabled:no-underline cursor-pointer disabled:cursor-default"
                onClick={handleResend}
                disabled={busy || resendIn > 0}
              >
                {submitting === "resend" ? "Sending…" : `Resend ${mode === "check-inbox" ? "link" : "code"}${resendIn > 0 ? ` in ${resendIn}s` : ""}`}
              </button>
            </div>
          )}

          {mode === "forgot-password" && !usesEmailLinks && (
            <div className="mt-3 text-center">
              <button
                type="button"
                className="text-xs text-indigo-600 font-medium hover:underline cursor-pointer"
                onClick={() => switchMode("reset-password")}
                disabled={busy}
              >
                Already have a reset code?
              </button>
            </div>
          )}

          {(mode === "login" || mode === "register") && GOOGLE_ENABLED && (
            <>
              <div className="relative mt-6 mb-4">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-slate-200" />
                </div>
                <div className="relative flex justify-center text-sm">
                  <span className="px-2 bg-white text-slate-500 text-xs uppercase tracking-wider font-semibold">Or continue with</span>
                </div>
              </div>

              <div ref={googleBoxRef} className="relative flex justify-center w-full min-h-[44px]">
                <GoogleLogin
                  onSuccess={res => handleGoogleSuccess(res.credential)}
                  onError={() => setFormError("Google sign-in was cancelled or couldn't be completed. Please try again.")}
                  text={mode === "register" ? "signup_with" : "signin_with"}
                  theme="outline"
                  size="large"
                  shape="rectangular"
                  width={String(googleWidth)}
                />
                {submitting === "google" && (
                  <div className="absolute inset-0 bg-white/80 flex items-center justify-center gap-2 text-xs font-semibold text-slate-600 rounded-md">
                    <Loader2 size={16} className="animate-spin text-indigo-600" />
                    Signing in with Google…
                  </div>
                )}
              </div>
            </>
          )}

          <div className="mt-6 text-center text-xs text-slate-500">
            {mode === "login" ? (
              <>
                Don't have an account?{" "}
                <button type="button" disabled={busy} className="text-indigo-600 font-bold hover:underline cursor-pointer" onClick={() => switchMode("register")}>
                  Sign up here
                </button>
              </>
            ) : (
              <>
                {mode === "register" ? "Already have an account?" : mode === "verify-email" || mode === "check-inbox" ? "Wrong email or already verified?" : "Remembered your password?"}{" "}
                <button type="button" disabled={busy} className="text-indigo-600 font-bold hover:underline cursor-pointer" onClick={() => switchMode("login")}>
                  Log in here
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
