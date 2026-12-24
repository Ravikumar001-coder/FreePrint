import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useAuth, readJson } from "../auth/AuthContext";
import type { SubscriptionPlan } from "../types";

/**
 * Single source of truth for subscription plans (tiers).
 *
 * Every screen (header badge, Studio cost estimator, plan picker, Admin Console, User Management)
 * reads plans from here, mapped one way from the server's rows. Admin changes go through
 * createPlan / updatePlan / deletePlan, which save on the server and then reload the list here,
 * in other open tabs, and (on focus) in every other user's browser. Nothing is kept only in React state.
 */

/** Shown only until the server's plans arrive, or if it has none. Mirrors the seeded Free plan. */
export const FALLBACK_FREE_PLAN: SubscriptionPlan = {
  id: "free",
  name: "Free Student",
  pricePerMonth: 0,
  description: "",
  features: ["Standard features"],
  maxPagesLimit: 40,
  costMultiplier: 1,
  weeklyCredits: 50,
  allowsWatermarkRemoval: false,
  allowsCustomPresets: false,
  allowsPriorityProcessing: false,
  allowsBatchProcessing: false,
  maxBatchSize: 1,
  isActive: true,
};

const FEATURE_FLAGS: [key: string, label: string][] = [
  ["allows_watermark_removal", "Watermark Customization"],
  ["allows_custom_presets", "Custom Presets"],
  ["allows_priority_processing", "Priority Processing"],
  ["allows_batch_processing", "Batch Processing"],
];

/** The one mapping from a server plan row to the client shape. */
export function mapPlan(p: any): SubscriptionPlan {
  const flagFeatures = FEATURE_FLAGS.filter(([key]) => p[key]).map(([, label]) => label);
  let extras: string[] = [];
  try {
    const parsed = p.features_json ? JSON.parse(p.features_json) : [];
    if (Array.isArray(parsed)) extras = parsed.filter((f: unknown) => typeof f === "string" && f.trim());
  } catch {
    /* malformed features_json: ignore the extras */
  }
  const features = [...flagFeatures, ...extras.filter(f => !flagFeatures.includes(f))];
  const multiplier = Number(p.cost_multiplier);
  return {
    id: p.plan_slug,
    dbId: p.plan_id,
    name: p.plan_name,
    pricePerMonth: Number(p.price_monthly) || 0,
    description: p.description || "",
    features: features.length ? features : ["Standard features"],
    customFeatures: extras,
    // 0 = unlimited, everywhere. Never NaN: a bad value falls back to the Free default.
    maxPagesLimit: Number.isFinite(Number(p.max_pages_per_file)) ? Math.max(0, Number(p.max_pages_per_file)) : FALLBACK_FREE_PLAN.maxPagesLimit,
    costMultiplier: Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1,
    maxFileSizeMb: p.max_file_size_mb,
    maxUploadsPerMonth: p.max_uploads_per_month,
    weeklyCredits: Number(p.weekly_credits) || 0,
    allowsWatermarkRemoval: !!p.allows_watermark_removal,
    allowsCustomPresets: !!p.allows_custom_presets,
    allowsPriorityProcessing: !!p.allows_priority_processing,
    allowsBatchProcessing: !!p.allows_batch_processing,
    maxBatchSize: p.max_batch_size,
    isActive: p.is_active !== false,
    tier: p.plan_tier,
  };
}

/** Find the plan a subscription id refers to: slug, database uuid, or legacy "plan-<slug>". Empty = Free. */
export function resolvePlanIn(plans: SubscriptionPlan[], subscriptionId?: string | null): SubscriptionPlan | undefined {
  const sid = (subscriptionId || "").trim();
  if (!sid || sid === "plan-free") return plans.find(p => p.id === "free");
  return plans.find(p => p.id === sid || p.dbId === sid || `plan-${p.id}` === sid);
}

export interface PlanMutationResult {
  plan: SubscriptionPlan;
  /** Non-blocking sanity warnings from the server (e.g. a dearer plan giving fewer credits). */
  warnings: string[];
}

interface PlansContextValue {
  /** Every plan, inactive ones included (flagged isActive: false), in display order. */
  plans: SubscriptionPlan[];
  /** Plans a user can choose. */
  activePlans: SubscriptionPlan[];
  loading: boolean;
  error: string | null;
  /** The logged-in user's real plan (Free for guests). Never a simulated one. */
  currentPlan: SubscriptionPlan;
  resolvePlan: (subscriptionId?: string | null) => SubscriptionPlan | undefined;
  reload: () => Promise<void>;
  createPlan: (body: Record<string, unknown>) => Promise<PlanMutationResult>;
  updatePlan: (slug: string, patch: Record<string, unknown>) => Promise<PlanMutationResult>;
  deletePlan: (slug: string) => Promise<void>;
}

const PLANS_CHANGED_KEY = "imposer_plans_changed";
/** Re-check the plans when the tab regains focus, at most this often. */
const FOCUS_REFRESH_MS = 30_000;

const PlansContext = createContext<PlansContextValue | null>(null);

async function errorMessage(res: Response, fallback: string) {
  const data = await readJson(res);
  if (Array.isArray(data?.errors) && data.errors.length) return data.errors.join("\n");
  return typeof data?.error === "string" ? data.error : fallback;
}

export function PlansProvider({ children }: { children: React.ReactNode }) {
  const { tier, authFetch, refreshUser, isAuthenticated } = useAuth();
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const lastLoadRef = useRef(0);
  const loadSeqRef = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    lastLoadRef.current = Date.now();
    try {
      const res = await fetch("/api/subscriptions/plans", { cache: "no-store" });
      if (!res.ok) throw new Error(await errorMessage(res, "Couldn't load subscription plans."));
      const rows = await res.json();
      if (seq !== loadSeqRef.current) return; // a newer load finished first
      setPlans(Array.isArray(rows) ? rows.map(mapPlan) : []);
      setError(null);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      // Keep the last good list; only the very first load falls back to the Free defaults.
      setError(err instanceof Error ? err.message : "Couldn't load subscription plans.");
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  // Admin changes made elsewhere: another tab (storage event) or another person (picked up on focus).
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === PLANS_CHANGED_KEY) {
        void reload();
        if (isAuthenticated) void refreshUser();
      }
    };
    const onFocus = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastLoadRef.current < FOCUS_REFRESH_MS) return;
      void reload();
      if (isAuthenticated) void refreshUser(); // the user's own plan or credits may have been changed by an admin
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [reload, refreshUser, isAuthenticated]);

  /** After a successful change: reload here, tell other tabs, refresh this user's own plan data. */
  const afterChange = useCallback(async () => {
    try {
      localStorage.setItem(PLANS_CHANGED_KEY, String(Date.now()));
    } catch {
      /* storage unavailable: other tabs pick it up on focus */
    }
    await Promise.all([reload(), refreshUser()]);
  }, [reload, refreshUser]);

  const send = useCallback(async (url: string, method: string, body: unknown, fallback: string) => {
    let res: Response;
    try {
      res = await authFetch(url, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new Error("Can't reach the server. Check your connection; nothing was changed.");
    }
    if (!res.ok) throw new Error(await errorMessage(res, fallback));
    return readJson(res);
  }, [authFetch]);

  const createPlan = useCallback(async (body: Record<string, unknown>) => {
    const saved = await send("/api/admin/plans", "POST", body, "Couldn't create the plan.");
    await afterChange();
    return { plan: mapPlan(saved), warnings: Array.isArray(saved.warnings) ? saved.warnings : [] };
  }, [send, afterChange]);

  const updatePlan = useCallback(async (slug: string, patch: Record<string, unknown>) => {
    const saved = await send(`/api/admin/plans/${encodeURIComponent(slug)}`, "PATCH", patch, "Couldn't save the plan.");
    await afterChange();
    return { plan: mapPlan(saved), warnings: Array.isArray(saved.warnings) ? saved.warnings : [] };
  }, [send, afterChange]);

  const deletePlan = useCallback(async (slug: string) => {
    await send(`/api/admin/plans/${encodeURIComponent(slug)}`, "DELETE", undefined, "Couldn't delete the plan.");
    await afterChange();
  }, [send, afterChange]);

  const resolvePlan = useCallback((subscriptionId?: string | null) => resolvePlanIn(plans, subscriptionId), [plans]);

  const value = useMemo<PlansContextValue>(() => {
    const free = plans.find(p => p.id === "free") ?? FALLBACK_FREE_PLAN;
    // A subscription that matches no plan (removed before deletion was guarded) is treated as Free,
    // exactly as the server does when it checks limits.
    const currentPlan = (tier ? resolvePlanIn(plans, tier) : undefined) ?? free;
    return {
      plans,
      activePlans: plans.filter(p => p.isActive !== false),
      loading,
      error,
      currentPlan,
      resolvePlan,
      reload,
      createPlan,
      updatePlan,
      deletePlan,
    };
  }, [plans, loading, error, tier, resolvePlan, reload, createPlan, updatePlan, deletePlan]);

  return <PlansContext.Provider value={value}>{children}</PlansContext.Provider>;
}

export function usePlans(): PlansContextValue {
  const ctx = useContext(PlansContext);
  if (!ctx) throw new Error("usePlans must be used inside <PlansProvider>");
  return ctx;
}
