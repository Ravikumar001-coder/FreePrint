import React, { useState } from "react";
import { Ticket, Plus, X, Trash2, Loader2, Percent, ToggleLeft, ToggleRight, User as UserIcon } from "lucide-react";
import type { CouponCode } from "../../types";
import { useAuth, readJson } from "../../auth/AuthContext";
import { useToast } from "../ui/toast";

/**
 * Admin Console → Voucher Coupon Engine.
 * Every change is checked here, saved on the server (which validates and audits it), and the list
 * shows what the server stored. Nothing changes on screen unless the server accepted it.
 */

/** The one mapping from a server coupon row to the client shape. */
export function mapCoupon(c: any): CouponCode {
  return {
    id: c.coupon_id,
    code: c.code,
    discountType: c.discount_type,
    discountValue: Number(c.discount_value) || 0,
    freeCredits: Number(c.free_credits) || 0,
    description: c.description || "",
    usageLimit: c.usage_limit == null ? undefined : Number(c.usage_limit),
    usedCount: Number(c.used_count) || 0,
    active: !!c.is_active,
    assignedUserId: c.assigned_user_id || undefined,
  };
}

const CODE_RE = /^[A-Z0-9][A-Z0-9-]{2,29}$/;

interface Draft {
  code: string;
  withDiscount: boolean;
  type: "percent" | "fixed" | "free";
  value: string;
  withCredits: boolean;
  credits: string;
  limited: boolean;
  limit: string;
  description: string;
}

const EMPTY: Draft = { code: "", withDiscount: true, type: "percent", value: "15", withCredits: false, credits: "100", limited: false, limit: "10", description: "" };

type Errors = Partial<Record<keyof Draft | "benefit", string>>;

/** Same rules as the server (validateCouponInput). */
function validate(d: Draft, coupons: CouponCode[]): Errors {
  const e: Errors = {};
  const code = d.code.trim().toUpperCase();
  if (!CODE_RE.test(code)) e.code = "3-30 letters, digits or dashes (e.g. MONSOON30).";
  else if (coupons.some(c => c.code.toUpperCase() === code)) e.code = `"${code}" already exists.`;
  if (!d.withDiscount && !d.withCredits) e.benefit = "Pick a discount, free credits, or both.";
  if (d.withDiscount && d.type !== "free") {
    const v = Number(d.value);
    if (d.value.trim() === "" || !Number.isFinite(v)) e.value = "Enter a number.";
    else if (d.type === "percent" && (v < 1 || v > 100)) e.value = "A percentage must be between 1 and 100.";
    else if (d.type === "fixed" && (v <= 0 || v > 100000)) e.value = "Enter more than ₹0 (at most ₹100,000).";
  }
  if (d.withCredits) {
    const v = Number(d.credits);
    if (!Number.isInteger(v) || v < 1 || v > 100000) e.credits = "Whole number from 1 to 100,000.";
  }
  if (d.limited) {
    const v = Number(d.limit);
    if (!Number.isInteger(v) || v < 1 || v > 1000000) e.limit = "Whole number, 1 or more.";
  }
  if (d.description.trim().length > 200) e.description = "At most 200 characters.";
  return e;
}

interface Props {
  coupons: CouponCode[];
  setCoupons: React.Dispatch<React.SetStateAction<CouponCode[]>>;
  /** Reload from the server (used after a failed change, so the list never shows a stale guess). */
  reload: () => Promise<void>;
}

export default function CouponsSection({ coupons, setCoupons, reload }: Props) {
  const { authFetch } = useAuth();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState<string | null>(null); // "new" or a coupon id

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft(d => ({ ...d, [k]: v }));

  /** Send a change; on success put the server's copy in the list, on failure show why and resync. */
  const send = async (url: string, method: string, body?: unknown): Promise<any | null> => {
    let res: Response;
    try {
      res = await authFetch(url, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      toast.error("Can't reach the server. Nothing was changed.");
      return null;
    }
    const data = await readJson(res);
    if (!res.ok) {
      toast.error(Array.isArray(data?.errors) && data.errors.length ? data.errors.join(" ") : data?.error || "The server refused the change.");
      void reload();
      return null;
    }
    return data;
  };

  const patch = async (c: CouponCode, body: Record<string, unknown>, okMessage: string) => {
    if (busy) return;
    setBusy(c.id);
    try {
      const saved = await send(`/api/admin/coupons/${encodeURIComponent(c.id)}`, "PATCH", body);
      if (saved) {
        setCoupons(prev => prev.map(x => (x.id === c.id ? mapCoupon(saved) : x)));
        toast.success(okMessage);
      }
    } finally {
      setBusy(null);
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const errs = validate(draft, coupons);
    setErrors(errs);
    if (Object.keys(errs).length) return;
    const code = draft.code.trim().toUpperCase();
    setBusy("new");
    try {
      const saved = await send("/api/admin/coupons", "POST", {
        code,
        discount_type: draft.withDiscount ? draft.type : "none",
        discount_value: draft.withDiscount ? (draft.type === "free" ? 100 : Number(draft.value)) : 0,
        free_credits: draft.withCredits ? Number(draft.credits) : 0,
        description: draft.description.trim(),
        usage_limit: draft.limited ? Number(draft.limit) : null,
        is_active: true,
      });
      if (saved) {
        setCoupons(prev => [mapCoupon(saved), ...prev]);
        toast.success(`Voucher "${code}" created.`);
        setDraft(EMPTY);
        setAdding(false);
      }
    } finally {
      setBusy(null);
    }
  };

  const toggleActive = (c: CouponCode) => {
    const exhausted = c.usageLimit !== undefined && c.usedCount >= c.usageLimit;
    if (!c.active && exhausted) {
      const next = c.usedCount + 5;
      if (!window.confirm(`"${c.code}" has used all ${c.usageLimit} uses. Raise the limit to ${next} and reactivate it?`)) return;
      void patch(c, { is_active: true, usage_limit: next }, `"${c.code}" reactivated with a limit of ${next}.`);
      return;
    }
    void patch(c, { is_active: !c.active }, c.active ? `"${c.code}" paused.` : `"${c.code}" is active again.`);
  };

  const setLimit = (c: CouponCode, limit: number | null) => {
    void patch(c, { usage_limit: limit }, limit === null ? `"${c.code}" now has unlimited uses.` : `"${c.code}" limit set to ${limit}.`);
  };

  const remove = async (c: CouponCode) => {
    if (busy || !window.confirm(`Delete the voucher "${c.code}"? This can't be undone.`)) return;
    setBusy(c.id);
    try {
      if (await send(`/api/admin/coupons/${encodeURIComponent(c.id)}`, "DELETE")) {
        setCoupons(prev => prev.filter(x => x.id !== c.id));
        toast.success(`Voucher "${c.code}" deleted.`);
      }
    } finally {
      setBusy(null);
    }
  };

  const input = "text-xs rounded-lg border p-2 bg-white focus:ring-1 focus:ring-indigo-500 w-full disabled:bg-slate-100 disabled:text-slate-400";
  const border = (k: keyof Errors) => (errors[k] ? "border-red-300" : "border-slate-200");
  const err = (k: keyof Errors) => (errors[k] ? <span className="text-[10px] text-red-600">{errors[k]}</span> : null);
  const label = "text-[9px] font-bold text-slate-500 uppercase";

  return (
    <div className="bg-white rounded-2xl border border-slate-100 p-5 shadow-xs flex flex-col gap-4">
      <div className="flex justify-between items-center pb-3 border-b border-slate-50">
        <div>
          <h3 className="text-xs font-black uppercase text-slate-800 tracking-wider flex items-center gap-1.5">
            <Ticket size={14} className="text-slate-500" />
            Voucher Coupon Engine
          </h3>
          <p className="text-[10px] text-slate-400">Discounts (1-100% or a fixed ₹ amount, or fully free) and free credits.</p>
        </div>
        <button
          onClick={() => { setAdding(a => !a); setErrors({}); setDraft(EMPTY); }}
          disabled={!!busy}
          className="p-1.5 font-bold hover:bg-slate-100 text-indigo-600 hover:text-indigo-800 text-xs rounded-lg flex items-center gap-1 transition-colors cursor-pointer border border-slate-200 disabled:opacity-50"
        >
          <Plus size={14} />
          Add Code
        </button>
      </div>

      {adding && (
        <form onSubmit={submit} noValidate className="bg-indigo-50/40 p-4 border border-indigo-100 rounded-xl flex flex-col gap-3 animate-fade-in">
          <div className="flex justify-between items-center pb-1 border-b border-indigo-100/40">
            <span className="text-[10px] font-bold text-indigo-900 uppercase tracking-widest">New Voucher</span>
            <button type="button" onClick={() => setAdding(false)} aria-label="Close" className="text-slate-400 hover:text-slate-700 cursor-pointer"><X size={14} /></button>
          </div>
          <fieldset disabled={busy === "new"} className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className={label}>Voucher code</span>
              <input type="text" value={draft.code} onChange={e => set("code", e.target.value.toUpperCase())} placeholder="e.g. MONSOON30" className={`${input} ${border("code")} font-mono`} />
              {err("code")}
            </label>

            <div className="flex flex-wrap gap-4 text-[10px] font-bold text-slate-700">
              <label className="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" checked={draft.withDiscount} onChange={e => set("withDiscount", e.target.checked)} /> Price discount</label>
              <label className="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" checked={draft.withCredits} onChange={e => set("withCredits", e.target.checked)} /> Free credits</label>
            </div>
            {err("benefit")}

            {draft.withDiscount && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className={label}>Discount type</span>
                  <select value={draft.type} onChange={e => set("type", e.target.value as Draft["type"])} className={`${input} border-slate-200`}>
                    <option value="percent">Percentage (%)</option>
                    <option value="fixed">Fixed amount (₹)</option>
                    <option value="free">100% free</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className={label}>{draft.type === "percent" ? "Percent off (1-100)" : draft.type === "fixed" ? "Amount off (₹)" : "Amount"}</span>
                  <input
                    type="number" min="0" max={draft.type === "percent" ? 100 : undefined} disabled={draft.type === "free"}
                    value={draft.type === "free" ? "100" : draft.value} onChange={e => set("value", e.target.value)} className={`${input} ${border("value")}`}
                  />
                  {err("value")}
                </label>
              </div>
            )}

            {draft.withCredits && (
              <label className="flex flex-col gap-1">
                <span className={label}>Free credits</span>
                <input type="number" min="1" step="1" value={draft.credits} onChange={e => set("credits", e.target.value)} className={`${input} ${border("credits")}`} />
                {err("credits")}
              </label>
            )}

            <div className="flex flex-col gap-1">
              <label className="flex items-center gap-1.5 text-[10px] font-bold text-slate-700 cursor-pointer">
                <input type="checkbox" checked={draft.limited} onChange={e => set("limited", e.target.checked)} /> Limit the number of uses
              </label>
              {draft.limited ? (
                <>
                  <input type="number" min="1" value={draft.limit} onChange={e => set("limit", e.target.value)} aria-label="Maximum uses" className={`${input} ${border("limit")}`} />
                  {err("limit")}
                </>
              ) : (
                <span className="text-[10px] text-slate-400 italic">Unlimited uses (each person can still use it once).</span>
              )}
            </div>

            <label className="flex flex-col gap-1">
              <span className={label}>Description</span>
              <input type="text" value={draft.description} onChange={e => set("description", e.target.value)} placeholder="e.g. 15% off for exam season" className={`${input} ${border("description")}`} />
              {err("description")}
            </label>
          </fieldset>
          <button
            type="submit"
            disabled={busy === "new"}
            className="w-full bg-slate-900 text-white text-xs font-bold uppercase tracking-wider py-2.5 rounded-lg hover:bg-slate-800 cursor-pointer disabled:opacity-60 flex items-center justify-center gap-2"
          >
            {busy === "new" && <Loader2 size={14} className="animate-spin" />}
            {busy === "new" ? "Creating…" : "Create Voucher"}
          </button>
        </form>
      )}

      <div className="flex flex-col gap-2.5">
        {coupons.length === 0 && <p className="text-[11px] text-slate-500">No vouchers yet.</p>}
        {coupons.map(c => {
          const hasLimit = c.usageLimit !== undefined;
          const exhausted = hasLimit && c.usedCount >= (c.usageLimit as number);
          const rowBusy = busy === c.id;
          const used = c.usedCount > 0;
          return (
            <div
              key={c.id}
              className={`border rounded-xl p-3.5 text-xs flex flex-col md:flex-row md:items-center justify-between gap-3.5 ${
                c.active && !exhausted ? "border-slate-100 bg-white shadow-xs" : "border-slate-200/60 bg-gray-50/50 opacity-70"
              }`}
            >
              <div className="flex items-start gap-2.5 flex-1 min-w-0">
                <div className="mt-1 shrink-0 flex flex-col gap-1">
                  {c.discountType === "free" && <span className="p-1 px-2.5 bg-emerald-500 text-white text-[9px] font-extrabold uppercase font-mono rounded">Free</span>}
                  {c.discountType === "percent" && <span className="p-1 px-2.5 bg-indigo-500 text-white text-[9px] font-extrabold font-mono rounded flex items-center"><Percent size={10} className="mr-0.5" />{c.discountValue}%</span>}
                  {c.discountType === "fixed" && <span className="p-1 px-2.5 bg-indigo-500 text-white text-[9px] font-extrabold font-mono rounded">₹{c.discountValue}</span>}
                  {(c.freeCredits ?? 0) > 0 && <span className="p-1 px-2.5 bg-emerald-100 border border-emerald-200 text-emerald-700 text-[9px] font-extrabold font-mono rounded">+{c.freeCredits} Cr</span>}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="bg-slate-100 text-indigo-700 px-1.5 py-0.5 rounded border border-slate-200 font-bold tracking-widest text-[10px]">{c.code}</code>
                    {c.assignedUserId && <span className="text-[8px] bg-sky-100 text-sky-700 font-extrabold px-1.5 py-0.5 rounded-full uppercase flex items-center gap-0.5"><UserIcon size={8} /> Personal</span>}
                    {!c.active && <span className="text-[8px] bg-red-100 text-red-700 font-extrabold px-1.5 py-0.5 rounded-full uppercase">Paused</span>}
                    {exhausted && <span className="text-[8px] bg-amber-100 text-amber-700 font-extrabold px-1.5 py-0.5 rounded-full uppercase">No uses left</span>}
                    {rowBusy && <Loader2 size={11} className="animate-spin text-slate-400" />}
                  </div>
                  <p className="text-[10px] text-slate-500 mt-1 truncate">{c.description}</p>
                  <div className="flex flex-wrap items-center gap-3 mt-1.5">
                    <span className="text-[9.5px] text-slate-400 font-mono">
                      Used: <b className="text-slate-700 font-black">{c.usedCount}</b> {hasLimit ? `/ ${c.usageLimit}` : "(unlimited)"}
                    </span>
                    {hasLimit && !c.assignedUserId && (
                      <div className="flex items-center gap-1.5 bg-slate-50 p-1 px-2 border border-slate-200/50 rounded-lg">
                        <span className="text-[8.5px] uppercase font-bold text-slate-400">Limit:</span>
                        <button
                          onClick={() => setLimit(c, (c.usageLimit as number) - 1)}
                          disabled={!!busy || (c.usageLimit as number) - 1 < Math.max(1, c.usedCount)}
                          className="w-4 h-4 rounded bg-white hover:bg-slate-200 border border-slate-200 text-[10px] font-bold flex items-center justify-center cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                          title="Lower the limit by 1 (not below the uses so far)"
                        >-</button>
                        <span className="font-mono text-[9px] font-black text-indigo-700 px-1">{c.usageLimit}</span>
                        <button
                          onClick={() => setLimit(c, (c.usageLimit as number) + 5)}
                          disabled={!!busy}
                          className="w-5 h-4 rounded bg-white hover:bg-slate-200 border border-slate-200 text-[10px] font-bold flex items-center justify-center cursor-pointer disabled:opacity-40"
                          title="Raise the limit by 5"
                        >+5</button>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-3 shrink-0 self-end md:self-auto">
                {!c.assignedUserId && (
                  <button
                    onClick={() => setLimit(c, hasLimit ? null : Math.max(10, c.usedCount + 5))}
                    disabled={!!busy}
                    className="flex flex-col items-center gap-0.5 px-2 py-1 bg-slate-50/50 border border-slate-100 rounded-lg text-[10px] font-semibold text-slate-600 cursor-pointer disabled:opacity-50"
                    title={hasLimit ? "Remove the usage limit" : "Add a usage limit"}
                  >
                    <span className="text-[8px] uppercase tracking-wider text-slate-400 font-bold">Uses</span>
                    <span className="flex items-center gap-1">
                      {hasLimit ? <ToggleRight size={20} className="text-emerald-500" /> : <ToggleLeft size={20} className="text-slate-400" />}
                      <span className={`font-mono text-[9px] font-bold ${hasLimit ? "text-emerald-600" : "text-slate-400"}`}>{hasLimit ? "LIMITED" : "UNLIMITED"}</span>
                    </span>
                  </button>
                )}
                <button
                  onClick={() => toggleActive(c)}
                  disabled={!!busy}
                  className="flex flex-col items-center gap-0.5 px-2 py-1 bg-slate-50/50 border border-slate-100 rounded-lg text-[10px] font-semibold text-slate-600 cursor-pointer disabled:opacity-50"
                  aria-label={c.active ? `Pause ${c.code}` : `Activate ${c.code}`}
                >
                  <span className="text-[8px] uppercase tracking-wider text-slate-400 font-bold">Status</span>
                  <span className="flex items-center gap-1">
                    {c.active ? <ToggleRight size={20} className="text-indigo-600" /> : <ToggleLeft size={20} className="text-slate-400" />}
                    <span className={`font-mono text-[9px] font-bold ${c.active ? "text-indigo-600" : "text-slate-400"}`}>{c.active ? "ACTIVE" : "PAUSED"}</span>
                  </span>
                </button>
                <button
                  onClick={() => remove(c)}
                  disabled={!!busy || used}
                  className="text-slate-400 hover:text-red-500 p-1.5 rounded transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:text-slate-400"
                  title={used ? "Already redeemed: pause it instead" : "Delete voucher"}
                  aria-label={`Delete ${c.code}`}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
