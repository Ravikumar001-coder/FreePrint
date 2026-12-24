import React, { useMemo, useState } from "react";
import { Crown, Plus, X, Check, Save, Edit3, Trash2, Loader2, AlertTriangle, Power, Users } from "lucide-react";
import type { SubscriptionPlan } from "../../types";
import { usePlans } from "../../plans/PlansContext";
import { useToast } from "../ui/toast";

/**
 * Admin Console → Imposition Subscription Tiers.
 * Add, edit, (de)activate and remove plans. Every change is validated here first, saved on the
 * server (which validates again), and then reloaded everywhere through PlansProvider.
 */

interface Draft {
  name: string;
  price: string;
  description: string;
  credits: string;
  unlimited: boolean;
  limit: string;
  multiplier: string;
  watermark: boolean;
  presets: boolean;
  priority: boolean;
  batch: boolean;
  batchSize: string;
  features: string[];
}

type DraftErrors = Partial<Record<keyof Draft, string>>;

const EMPTY_DRAFT: Draft = {
  name: "",
  price: "0",
  description: "",
  credits: "500",
  unlimited: false,
  limit: "100",
  multiplier: "0.8",
  watermark: false,
  presets: false,
  priority: false,
  batch: false,
  batchSize: "1",
  features: [],
};

const draftOf = (p: SubscriptionPlan): Draft => ({
  name: p.name,
  price: String(p.pricePerMonth),
  description: p.description,
  credits: String(p.weeklyCredits ?? 0),
  unlimited: p.maxPagesLimit === 0,
  limit: p.maxPagesLimit === 0 ? "100" : String(p.maxPagesLimit),
  multiplier: String(p.costMultiplier),
  watermark: !!p.allowsWatermarkRemoval,
  presets: !!p.allowsCustomPresets,
  priority: !!p.allowsPriorityProcessing,
  batch: !!p.allowsBatchProcessing,
  batchSize: String(p.maxBatchSize ?? 1),
  features: p.customFeatures ?? [],
});

const slugOf = (name: string) => name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const isNum = (s: string) => s.trim() !== "" && Number.isFinite(Number(s));
const isInt = (s: string) => isNum(s) && Number.isInteger(Number(s));

/** Same rules as the server (validatePlanInput), so mistakes show before anything is sent. */
function validateDraft(d: Draft, plans: SubscriptionPlan[], editing: SubscriptionPlan | null): DraftErrors {
  const e: DraftErrors = {};
  const name = d.name.trim();
  if (name.length < 2 || name.length > 60) e.name = "Name must be 2-60 characters.";
  else if (plans.some(p => p.id !== editing?.id && p.name.trim().toLowerCase() === name.toLowerCase())) e.name = "Another plan already has this name.";
  else if (!editing) {
    const slug = slugOf(name);
    if (slug.length < 2) e.name = "Use at least 2 letters or digits.";
    else if (plans.some(p => p.id === slug)) e.name = `A plan with the id "${slug}" already exists.`;
  }

  const price = Number(d.price);
  if (!isNum(d.price) || price < 0 || price > 1_000_000) e.price = "Price must be between 0 and 1,000,000.";
  else if (Math.round(price * 100) !== price * 100) e.price = "Use at most 2 decimal places.";
  else if (editing?.id === "free" && price !== 0) e.price = "The Free plan must stay free.";

  if (!isInt(d.credits) || Number(d.credits) < 0 || Number(d.credits) > 1_000_000) e.credits = "Weekly credits must be a whole number, 0 or more.";
  if (!d.unlimited && (!isInt(d.limit) || Number(d.limit) < 1 || Number(d.limit) > 100_000)) e.limit = "Page limit must be a whole number from 1 to 100,000 (or tick Unlimited).";
  const m = Number(d.multiplier);
  if (!isNum(d.multiplier) || m < 0.1 || m > 1) e.multiplier = "Multiplier must be between 0.1 and 1 (1 = no discount).";
  if (!isInt(d.batchSize) || Number(d.batchSize) < 1 || Number(d.batchSize) > 1000) e.batchSize = "Batch size must be a whole number from 1 to 1,000.";
  else if (d.batch && Number(d.batchSize) < 2) e.batchSize = "With Batch Processing on, allow at least 2 files per batch.";
  return e;
}

function bodyOf(d: Draft, editing: SubscriptionPlan | null): Record<string, unknown> {
  const price = Number(d.price);
  const body: Record<string, unknown> = {
    plan_name: d.name.trim(),
    price_monthly: price,
    description: d.description.trim(),
    weekly_credits: Number(d.credits),
    max_pages_per_file: d.unlimited ? 0 : Number(d.limit),
    cost_multiplier: Number(d.multiplier),
    allows_watermark_removal: d.watermark,
    allows_custom_presets: d.presets,
    allows_priority_processing: d.priority,
    allows_batch_processing: d.batch,
    max_batch_size: Number(d.batchSize),
    features: d.features,
  };
  if (!editing) {
    body.plan_slug = slugOf(d.name);
    body.plan_tier = price === 0 ? "free" : "pro";
  } else if (editing.id !== "free") {
    // Keep the tier consistent with the price (a priced plan can't sit in the free tier and vice versa).
    if (price === 0 && editing.tier !== "free") body.plan_tier = "free";
    if (price > 0 && (editing.tier === "free" || !editing.tier)) body.plan_tier = "pro";
  }
  return body;
}

interface Props {
  /** Admin's user list, to show how many users are on each plan. */
  users: { subscription_id?: string | null; is_deleted?: boolean }[];
}

export default function PlanTiersSection({ users }: Props) {
  const { plans, currentPlan, resolvePlan, createPlan, updatePlan, deletePlan, loading, error } = usePlans();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [newDraft, setNewDraft] = useState<Draft>(EMPTY_DRAFT);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<Draft>(EMPTY_DRAFT);
  const [errors, setErrors] = useState<DraftErrors>({});
  const [busy, setBusy] = useState<string | null>(null); // "new" or a plan id
  const [warnings, setWarnings] = useState<string[]>([]);

  const usersOnPlan = useMemo(() => {
    const counts = new Map<string, number>();
    for (const u of users) {
      if (u.is_deleted) continue;
      const id = resolvePlan(u.subscription_id)?.id ?? "free";
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [users, resolvePlan]);

  const editingPlan = plans.find(p => p.id === editingId) ?? null;

  const startAdd = () => {
    setAdding(a => !a);
    setNewDraft(EMPTY_DRAFT);
    setErrors({});
    setEditingId(null);
  };

  const startEdit = (plan: SubscriptionPlan) => {
    setEditingId(plan.id);
    setEditDraft(draftOf(plan));
    setErrors({});
    setAdding(false);
  };

  const reportWarnings = (list: string[]) => {
    setWarnings(list);
    if (list.length) toast.info("Saved, with warnings to review below.");
  };

  const submitNew = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const errs = validateDraft(newDraft, plans, null);
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy("new");
    try {
      const { plan, warnings: w } = await createPlan(bodyOf(newDraft, null));
      toast.success(`Plan "${plan.name}" created.`);
      reportWarnings(w);
      setAdding(false);
      setNewDraft(EMPTY_DRAFT);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't create the plan.");
    } finally {
      setBusy(null);
    }
  };

  const submitEdit = async () => {
    if (!editingPlan || busy) return;
    const errs = validateDraft(editDraft, plans, editingPlan);
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(editingPlan.id);
    try {
      const { plan, warnings: w } = await updatePlan(editingPlan.id, bodyOf(editDraft, editingPlan));
      toast.success(`Saved "${plan.name}".`);
      reportWarnings(w);
      setEditingId(null);
    } catch (err) {
      // The list was not changed (nothing optimistic to roll back); keep the editor open to fix it.
      toast.error(err instanceof Error ? err.message : "Couldn't save the plan.");
    } finally {
      setBusy(null);
    }
  };

  const toggleActive = async (plan: SubscriptionPlan) => {
    if (busy) return;
    const next = plan.isActive === false;
    if (!next && !window.confirm(`Deactivate "${plan.name}"? Nobody new can choose it; users already on it keep it.`)) return;
    setBusy(plan.id);
    try {
      const { warnings: w } = await updatePlan(plan.id, { is_active: next });
      toast.success(next ? `"${plan.name}" is active again.` : `"${plan.name}" deactivated.`);
      reportWarnings(w);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't change the plan.");
    } finally {
      setBusy(null);
    }
  };

  const remove = async (plan: SubscriptionPlan) => {
    if (busy) return;
    if (!window.confirm(`Delete the plan "${plan.name}"? This can't be undone.`)) return;
    setBusy(plan.id);
    try {
      await deletePlan(plan.id);
      toast.success(`Plan "${plan.name}" deleted.`);
      if (editingId === plan.id) setEditingId(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't delete the plan.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-100 p-5 shadow-xs flex flex-col gap-4">
      <div className="flex justify-between items-center pb-3 border-b border-slate-50">
        <div>
          <h3 className="text-xs font-black uppercase text-slate-800 tracking-wider flex items-center gap-1.5">
            <Crown size={14} className="text-slate-500" />
            Imposition Subscription Tiers
          </h3>
          <p className="text-[10px] text-slate-400">Prices in ₹. Changes apply to every user straight away.</p>
        </div>
        <button
          onClick={startAdd}
          disabled={!!busy}
          className="p-1.5 font-bold hover:bg-slate-100 text-indigo-600 hover:text-indigo-800 text-xs rounded-lg flex items-center gap-1 transition-colors cursor-pointer border border-slate-200 disabled:opacity-50"
        >
          <Plus size={14} />
          Add Tier
        </button>
      </div>

      {error && <p className="text-[11px] text-red-600">{error}</p>}

      {warnings.length > 0 && (
        <div role="status" className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-[11px] text-amber-800 flex gap-2">
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <div className="flex-1 flex flex-col gap-1">
            <b>Saved, but please check:</b>
            {warnings.map(w => <span key={w}>{w}</span>)}
          </div>
          <button onClick={() => setWarnings([])} aria-label="Dismiss warnings" className="self-start text-amber-600 hover:text-amber-900 cursor-pointer">
            <X size={14} />
          </button>
        </div>
      )}

      {adding && (
        <form onSubmit={submitNew} noValidate className="bg-indigo-50/40 p-4 border border-indigo-100 rounded-xl flex flex-col gap-3 animate-fade-in">
          <div className="flex justify-between items-center pb-1 border-b border-indigo-100/40">
            <span className="text-[10px] font-bold text-indigo-900 uppercase tracking-widest">New Subscription Tier</span>
            <button type="button" onClick={() => setAdding(false)} aria-label="Close" className="text-slate-400 hover:text-slate-700 cursor-pointer">
              <X size={14} />
            </button>
          </div>
          <PlanFields draft={newDraft} onChange={setNewDraft} errors={errors} disabled={busy === "new"} />
          {newDraft.name.trim() && <p className="text-[10px] text-slate-500">Plan id: <code>{slugOf(newDraft.name) || "—"}</code> (permanent)</p>}
          <button
            type="submit"
            disabled={busy === "new"}
            className="w-full bg-slate-900 text-white text-xs font-bold uppercase tracking-wider py-2.5 rounded-lg hover:bg-slate-800 cursor-pointer disabled:opacity-60 flex items-center justify-center gap-2"
          >
            {busy === "new" && <Loader2 size={14} className="animate-spin" />}
            {busy === "new" ? "Publishing…" : "Publish Tier"}
          </button>
        </form>
      )}

      {loading && plans.length === 0 ? (
        <p className="text-[11px] text-slate-500 flex items-center gap-2"><Loader2 size={12} className="animate-spin" /> Loading plans…</p>
      ) : (
        <div className="flex flex-col gap-3">
          {plans.map(plan => {
            const isMine = plan.id === currentPlan.id;
            const isEditing = plan.id === editingId;
            const inactive = plan.isActive === false;
            const count = usersOnPlan.get(plan.id) ?? 0;
            const planBusy = busy === plan.id;
            return (
              <div
                key={plan.id}
                className={`border rounded-2xl p-4 transition-all text-xs flex flex-col gap-3 ${
                  isMine ? "border-indigo-500" : "border-slate-100 bg-slate-50/30"
                } ${inactive ? "opacity-70" : ""}`}
              >
                {isEditing ? (
                  <PlanFields draft={editDraft} onChange={setEditDraft} errors={errors} disabled={planBusy} isFree={plan.id === "free"} />
                ) : (
                  <>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h4 className="font-extrabold text-slate-900 text-sm flex items-center gap-2 flex-wrap">
                          {plan.name}
                          {isMine && (
                            <span className="text-[8px] bg-indigo-100 text-indigo-700 font-extrabold uppercase px-1.5 py-0.5 rounded-full font-mono">Your plan</span>
                          )}
                          {inactive && (
                            <span className="text-[8px] bg-slate-200 text-slate-600 font-extrabold uppercase px-1.5 py-0.5 rounded-full font-mono">Inactive</span>
                          )}
                        </h4>
                        <p className="text-[10px] text-slate-500 mt-1">{plan.description}</p>
                      </div>
                      <div className="font-black font-mono text-indigo-600 text-right whitespace-nowrap">
                        ₹{plan.pricePerMonth}
                        <span className="text-[10px] text-slate-400 font-medium">/mo</span>
                      </div>
                    </div>
                    <div className="text-[10px] text-slate-500 font-mono font-bold flex flex-wrap gap-x-3 gap-y-1">
                      <span>{plan.weeklyCredits ?? 0} credits /wk</span>
                      <span>{plan.maxPagesLimit === 0 ? "Unlimited" : plan.maxPagesLimit} pages / run</span>
                      <span>{plan.costMultiplier}x cost multiplier</span>
                      <span className="flex items-center gap-1"><Users size={10} /> {count} user{count === 1 ? "" : "s"}</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {plan.features.map(feature => (
                        <span key={feature} className="text-[10px] bg-slate-100 text-slate-600 font-medium px-2 py-0.5 rounded-sm flex items-center gap-1">
                          <Check size={10} className="text-emerald-500 shrink-0" />
                          {feature}
                        </span>
                      ))}
                    </div>
                  </>
                )}

                <div className="flex justify-end gap-1.5 border-t border-slate-100 pt-2.5">
                  {isEditing ? (
                    <>
                      <button
                        onClick={() => { setEditingId(null); setErrors({}); }}
                        disabled={planBusy}
                        className="bg-slate-100 text-slate-600 hover:bg-slate-200 p-1.5 px-3 rounded-lg text-[10px] font-bold cursor-pointer disabled:opacity-50"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={submitEdit}
                        disabled={planBusy}
                        className="bg-indigo-600 text-white hover:bg-indigo-700 p-1.5 px-3 rounded-lg text-[10px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-60"
                      >
                        {planBusy ? <Loader2 size={10} className="animate-spin" /> : <Save size={10} />}
                        {planBusy ? "Saving…" : "Save Changes"}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        onClick={() => startEdit(plan)}
                        disabled={!!busy}
                        className="hover:bg-slate-100 text-slate-500 hover:text-indigo-600 p-1.5 rounded-lg text-[10px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                      >
                        <Edit3 size={11} />
                        Edit Details
                      </button>
                      {plan.id !== "free" && (
                        <button
                          onClick={() => toggleActive(plan)}
                          disabled={!!busy}
                          className="hover:bg-slate-100 text-slate-500 hover:text-amber-700 p-1.5 rounded-lg text-[10px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                        >
                          {planBusy ? <Loader2 size={11} className="animate-spin" /> : <Power size={11} />}
                          {inactive ? "Activate" : "Deactivate"}
                        </button>
                      )}
                      <button
                        onClick={() => remove(plan)}
                        disabled={plan.id === "free" || count > 0 || !!busy}
                        title={plan.id === "free" ? "The Free plan is every user's fallback" : count > 0 ? `${count} user(s) are on this plan: move them first, or deactivate it` : undefined}
                        className="hover:bg-red-50 text-slate-400 hover:text-red-600 p-1.5 rounded-lg text-[10px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed"
                      >
                        <Trash2 size={11} />
                        Remove
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function PlanFields({ draft, onChange, errors, disabled, isFree }: {
  draft: Draft;
  onChange: (d: Draft) => void;
  errors: DraftErrors;
  disabled?: boolean;
  isFree?: boolean;
}) {
  const [featureInput, setFeatureInput] = useState("");
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => onChange({ ...draft, [key]: value });
  const input = "text-xs rounded-lg border p-2 bg-white focus:ring-1 focus:ring-indigo-500 w-full disabled:opacity-60";
  const border = (k: keyof Draft) => (errors[k] ? "border-red-300" : "border-slate-200");
  const err = (k: keyof Draft) => errors[k] ? <span className="text-[10px] text-red-600">{errors[k]}</span> : null;
  const label = "text-[9px] font-bold text-slate-500 uppercase";

  const addFeature = () => {
    const f = featureInput.trim();
    if (f && !draft.features.includes(f)) set("features", [...draft.features, f]);
    setFeatureInput("");
  };

  return (
    <fieldset disabled={disabled} className="flex flex-col gap-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="flex flex-col gap-1">
          <span className={label}>Tier name</span>
          <input type="text" value={draft.name} onChange={e => set("name", e.target.value)} placeholder="e.g. Scholar Ultra" className={`${input} ${border("name")}`} />
          {err("name")}
        </label>
        <label className="flex flex-col gap-1">
          <span className={label}>Price per month (₹)</span>
          <input type="number" min="0" step="1" inputMode="decimal" value={draft.price} onChange={e => set("price", e.target.value)} readOnly={isFree} className={`${input} ${border("price")}`} />
          {err("price")}
        </label>
      </div>
      <label className="flex flex-col gap-1">
        <span className={label}>Short pitch</span>
        <input type="text" value={draft.description} onChange={e => set("description", e.target.value)} placeholder="Who is this plan for?" className={`${input} border-slate-200`} />
      </label>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <label className="flex flex-col gap-1">
          <span className={label}>Weekly credits</span>
          <input type="number" min="0" step="50" value={draft.credits} onChange={e => set("credits", e.target.value)} className={`${input} ${border("credits")}`} />
          {err("credits")}
        </label>
        <div className="flex flex-col gap-1">
          <span className={label}>Pages per run</span>
          <input
            type="number" min="1" step="10" value={draft.unlimited ? "" : draft.limit} placeholder={draft.unlimited ? "Unlimited" : ""}
            onChange={e => set("limit", e.target.value)} disabled={draft.unlimited} aria-label="Pages per run"
            className={`${input} ${border("limit")}`}
          />
          <label className="flex items-center gap-1.5 text-[10px] text-slate-600 cursor-pointer">
            <input type="checkbox" checked={draft.unlimited} onChange={e => set("unlimited", e.target.checked)} /> Unlimited
          </label>
          {err("limit")}
        </div>
        <label className="flex flex-col gap-1">
          <span className={label}>Cost multiplier (0.1–1)</span>
          <input type="number" min="0.1" max="1" step="0.05" value={draft.multiplier} onChange={e => set("multiplier", e.target.value)} className={`${input} ${border("multiplier")}`} />
          {err("multiplier")}
        </label>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className={label}>Unlocked features</span>
        <div className="grid grid-cols-2 gap-1.5 text-[11px] text-slate-700">
          {([
            ["watermark", "Watermark Customization"],
            ["presets", "Custom Presets (unlimited)"],
            ["priority", "Priority Processing"],
            ["batch", "Batch Processing"],
          ] as const).map(([key, text]) => (
            <label key={key} className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={draft[key]} onChange={e => set(key, e.target.checked)} /> {text}
            </label>
          ))}
        </div>
        {draft.batch && (
          <label className="flex items-center gap-2 text-[11px] text-slate-600">
            Max files per batch
            <input type="number" min="2" max="1000" value={draft.batchSize} onChange={e => set("batchSize", e.target.value)} className={`${input} ${border("batchSize")} w-20`} />
          </label>
        )}
        {err("batchSize")}
      </div>
      <div className="flex flex-col gap-1">
        <span className={label}>Extra feature lines (shown on the plan card)</span>
        <div className="flex gap-2">
          <input
            type="text" value={featureInput} onChange={e => setFeatureInput(e.target.value)} placeholder="e.g. Email support"
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); addFeature(); } }}
            className={`${input} border-slate-200 flex-1`}
          />
          <button type="button" onClick={addFeature} className="bg-indigo-600 text-white text-xs font-bold px-3 rounded-lg hover:bg-indigo-700 cursor-pointer">Add</button>
        </div>
        {draft.features.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-1">
            {draft.features.map(f => (
              <span key={f} className="text-[10px] bg-slate-100 text-slate-700 font-medium px-2 py-0.5 rounded-full flex items-center gap-1">
                {f}
                <button type="button" onClick={() => set("features", draft.features.filter(x => x !== f))} aria-label={`Remove ${f}`} className="text-slate-400 hover:text-slate-600 cursor-pointer">×</button>
              </span>
            ))}
          </div>
        )}
      </div>
    </fieldset>
  );
}
