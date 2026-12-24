import React, { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Crown, LogOut, ShieldAlert, Zap } from "lucide-react";
import { useToast } from "./ui/toast";
import { useAuth, AuthUser } from "../auth/AuthContext";

export function displayNameOf(user: AuthUser | null) {
  return user?.full_name || user?.name || user?.username || user?.email?.split("@")[0] || "Account";
}

export function Avatar({ user, size = 28 }: { user: AuthUser | null; size?: number }) {
  const [broken, setBroken] = useState(false);
  const name = displayNameOf(user);
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(part => part[0]!.toUpperCase())
    .join("");

  if (user?.avatar_url && !broken) {
    return (
      <img
        src={user.avatar_url}
        alt=""
        width={size}
        height={size}
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
        className="rounded-full object-cover shrink-0"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="rounded-full bg-indigo-600 text-white font-bold flex items-center justify-center shrink-0"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }}
    >
      {initials || "?"}
    </span>
  );
}

interface UserMenuProps {
  /** Display name of the user's plan, already resolved against the plan list. */
  planName: string;
  onChangePlan: () => void;
}

/** Header avatar button with an account dropdown (disclosure pattern, so items stay plain buttons). */
export default function UserMenu({ planName, onChangePlan }: UserMenuProps) {
  const { user, isAdmin, logout, logoutOtherDevices } = useAuth();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!user) return null;
  const name = displayNameOf(user);

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        aria-controls={panelId}
        aria-label="Account menu"
        className="flex items-center gap-1.5 pl-1 pr-2 py-1 rounded-full border border-slate-200 bg-white hover:bg-slate-50 transition-colors cursor-pointer"
      >
        <Avatar user={user} />
        <span className="text-xs font-semibold text-slate-700 max-w-[120px] truncate">{name.split(" ")[0]}</span>
        <ChevronDown size={14} className={`text-slate-400 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open && (
        <div
          id={panelId}
          className="absolute right-0 mt-2 w-64 bg-white border border-slate-200 rounded-xl shadow-xl z-50 overflow-hidden animate-fade-in"
        >
          <div className="p-3 flex items-center gap-3 border-b border-slate-100">
            <Avatar user={user} size={36} />
            <div className="min-w-0">
              <p className="text-sm font-bold text-slate-800 truncate">{name}</p>
              <p className="text-[11px] text-slate-500 truncate">{user.email}</p>
              {isAdmin && (
                <span className="mt-1 inline-flex items-center gap-1 text-[9px] bg-amber-100 text-amber-700 font-extrabold uppercase px-1.5 py-0.5 rounded-full font-mono tracking-wider">
                  <ShieldAlert size={9} /> Admin
                </span>
              )}
            </div>
          </div>

          <div className="p-2 flex flex-col gap-1">
            <div className="flex items-center justify-between px-2 py-1.5 text-xs">
              <span className="flex items-center gap-1.5 text-slate-500 font-medium"><Crown size={13} /> Tier</span>
              <span className="font-bold text-indigo-600 uppercase">{planName}</span>
            </div>
            <div className="flex items-center justify-between px-2 py-1.5 text-xs">
              <span className="flex items-center gap-1.5 text-slate-500 font-medium"><Zap size={13} /> Credits</span>
              <span className="font-bold text-amber-700">{user.credit_balance ?? 0}</span>
            </div>
            <button
              type="button"
              onClick={() => { setOpen(false); onChangePlan(); }}
              className="w-full text-left px-2 py-2 rounded-lg text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
            >
              Change plan
            </button>
          </div>

          <div className="p-2 border-t border-slate-100">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                logoutOtherDevices().catch(err => toast.error(err instanceof Error ? err.message : "Couldn't sign out other devices."));
              }}
              className="w-full flex items-center gap-2 px-2 py-2 rounded-lg text-xs font-bold text-slate-600 hover:bg-slate-50 cursor-pointer"
            >
              <LogOut size={14} />
              Sign out other devices
            </button>
            <button
              type="button"
              onClick={() => { setOpen(false); logout(); }}
              className="w-full flex items-center gap-2 px-2 py-2 rounded-lg text-xs font-bold text-red-600 hover:bg-red-50 cursor-pointer"
            >
              <LogOut size={14} />
              Logout
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
