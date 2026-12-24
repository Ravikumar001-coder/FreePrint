/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef } from "react";
import { 
  Printer, 
  Sparkles, 
  Download, 
  HelpCircle, 
  RotateCcw, 
  Layers, 
  Loader2, 
  AlertCircle,
  CheckCircle2,
  FileText,
  ShieldAlert,
  Crown,
  Ticket,
  Check,
  X,
  User,
  Menu,
  CircleUser,
  ChevronDown
} from "lucide-react";
import { PDFDocument, rgb, degrees, StandardFonts } from "pdf-lib";
import { ImpositionConfig, PresetMode, PDFMetadata, SubscriptionPlan, CouponCode } from "./types";
import { generateSheetLayout, createImposedPDF, parsePageSubset } from "./utils/imposer";
import ControlPanel from "./components/ControlPanel";
import PreviewGrid from "./components/PreviewGrid";
import CostEstimator from "./components/CostEstimator";

import AdminPanel from "./components/AdminPanel";
import UserMenu, { displayNameOf } from "./components/UserMenu";
import { useAuth, readJson } from "./auth/AuthContext";
import HistoryPanel from "./components/HistoryPanel";
import PdfPreview from "./components/PdfPreview";
import NotificationsPanel from "./components/NotificationsPanel";
import PlanSelectionModal from "./components/PlanSelectionModal";
import HelpModal from "./components/HelpModal";
import { Agentation } from "agentation";
import { usePdfThumbnails } from "./utils/usePdfThumbnails";
import { CinematicFooter } from "./components/ui/motion-footer";
import { getPDFFromDB, savePDFToDB, clearPDFFromDB, transferPDFInDB } from "./utils/indexedDB";
import { usePlans } from "./plans/PlansContext";

const DEFAULT_CONFIG: ImpositionConfig = {
  preset: "lecture",
  paperSize: "A4",
  pagesPerSheet: 4,
  columns: 2,
  rows: 2,
  duplexMode: "flip-long",
  margin: "compact",
  customMargins: { top: 12, bottom: 12, left: 12, right: 12 },
  pageNumbersEnabled: true,
  pageNumberPosition: "bottom",
  pageNumberFormat: "cell",
  pageNumberFontSize: 8,
  watermark: {
    type: "text",
    text: "",
    enabled: false,
    opacity: 0.1,
    size: 40,
  },
  cost: {
    costPerSheet: 1.0, // ₹1.0 standard Local rate
    duplexDiscount: 15, // 15% discount for duplex prints
  },
  selectedPages: "",
  scaleToFit: true,
  layoutFlow: "rows",
  gapHorizontal: 0,
  gapVertical: 0,
  cellPadding: { top: 14, bottom: 14, left: 14, right: 14 },
  _version: 2, // Force reset for users with broken configs
};

// ── Saved workspace (localStorage) ─────────────────────────────────────────────
const WORKSPACE_KEY = "imposer_workspace";
const LEGACY_WORKSPACE_KEYS = ["imposer_config", "imposer_pdf_metadata"]; // unowned: visible to anyone
const GUEST_ID_KEY = "imposer_guest_session";

interface SavedWorkspace { owner: string; config: ImpositionConfig; metadata: PDFMetadata | null }

/** A guest's work is tied to this tab's session, so the next visitor of a shared browser doesn't get it. */
function guestWorkspaceOwner(): string {
  try {
    let id = sessionStorage.getItem(GUEST_ID_KEY);
    if (!id) {
      id = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      sessionStorage.setItem(GUEST_ID_KEY, id);
    }
    return `guest:${id}`;
  } catch {
    return "guest:unavailable";
  }
}

function readWorkspace(): SavedWorkspace | null {
  try {
    LEGACY_WORKSPACE_KEYS.forEach(k => localStorage.removeItem(k));
    const raw = localStorage.getItem(WORKSPACE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed.owner !== "string") return null;
    const config = parsed.config && parsed.config._version === DEFAULT_CONFIG._version
      ? { ...DEFAULT_CONFIG, ...parsed.config }
      : DEFAULT_CONFIG;
    return { owner: parsed.owner, config, metadata: parsed.metadata ?? null };
  } catch {
    return null;
  }
}

function writeWorkspace(owner: string, config: ImpositionConfig, metadata: PDFMetadata | null) {
  try {
    localStorage.setItem(WORKSPACE_KEY, JSON.stringify({ owner, config, metadata } satisfies SavedWorkspace));
  } catch {
    // Quota or private mode: the workspace just won't survive a reload.
  }
}

export default function App() {
  // The workspace (PDF, its details, layout settings incl. watermark) starts empty and is restored
  // only once we know who is using the browser: see the workspace-owner effect below.
  const [config, setConfig] = useState<ImpositionConfig>(DEFAULT_CONFIG);
  const [pdfFileBytes, setPdfFileBytes] = useState<ArrayBuffer | null>(null);
  const [pdfMetadata, setPdfMetadata] = useState<PDFMetadata | null>(null);
  const [uploadLoading, setUploadLoading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  
  // Extract PDF Thumbnails dynamically
  const { thumbnails: pdfThumbnails } = usePdfThumbnails(pdfFileBytes);
  
  // Imposition processing state control
  const [imposing, setImposing] = useState(false);
  const [imposeProgressText, setImposeProgressText] = useState("");
  const [compileSuccessText, setCompileSuccessText] = useState<string | null>(null);

  // VIEW MODE
  const [viewMode, setViewMode] = useState<"print-designer" | "admin-console">("print-designer");

  // AUTH STATE — single source of truth lives in AuthContext
  const {
    user: currentUser,
    token: authToken,
    isAuthenticated,
    isLoading: authLoading,
    tier,
    logout,
    openAuthModal,
    authFetch,
    updateUser,
    refreshUser,
  } = useAuth();
  // ── WORKSPACE OWNERSHIP ──────────────────────────────────────────────────────
  // Saved work belongs to one account (or to one guest tab) and is shown only to it. Logging out,
  // or the session ending, wipes it from this browser; a guest who logs in keeps their file.
  const workspaceOwner = authLoading ? null : isAuthenticated && currentUser?.user_id ? `user:${currentUser.user_id}` : guestWorkspaceOwner();
  const ownerRef = useRef<string | null>(null);
  // Bumped whenever the workspace is replaced (wiped or restored). Work started before that (e.g. a
  // file still being read when the user logs out) is dropped instead of landing in the next workspace.
  const workspaceEpochRef = useRef(0);
  const [workspaceReady, setWorkspaceReady] = useState(false);

  useEffect(() => {
    if (!workspaceOwner) return;
    const prev = ownerRef.current;
    if (prev === workspaceOwner) return;
    ownerRef.current = workspaceOwner;
    // No "cancelled" flag tied to this effect's cleanup: React (dev) runs effects twice on mount and
    // the second run returns early above, which would orphan the restore. A late result is ignored
    // by checking the owner instead.
    const stillOwner = () => ownerRef.current === workspaceOwner;

    const wipeWorkspace = () => {
      workspaceEpochRef.current++;
      setPdfFileBytes(null);
      setPdfMetadata(null);
      setConfig(DEFAULT_CONFIG);
      setCompileSuccessText(null);
      writeWorkspace(workspaceOwner, DEFAULT_CONFIG, null);
      clearPDFFromDB().catch(err => console.error("Failed to clear saved PDF", err));
    };

    if (prev === null) {
      // First load: restore only what this owner saved; anything else stored here is removed.
      const saved = readWorkspace();
      if (saved && saved.owner === workspaceOwner) {
        workspaceEpochRef.current++;
        setConfig(saved.config);
        setPdfMetadata(saved.metadata);
        getPDFFromDB(workspaceOwner)
          .then(bytes => {
            if (!stillOwner()) return;
            if (bytes) setPdfFileBytes(bytes);
            else setPdfMetadata(null); // details without the file: drop them
          })
          .catch(err => console.error("Failed to load PDF from IndexedDB", err))
          .finally(() => { if (stillOwner()) setWorkspaceReady(true); });
      } else {
        wipeWorkspace();
        setWorkspaceReady(true);
      }
    } else if (prev.startsWith("guest:") && workspaceOwner.startsWith("user:")) {
      // Logged in: the file they were working on comes with them (e.g. to finish a download).
      transferPDFInDB(prev, workspaceOwner).catch(err => console.error("Failed to keep saved PDF", err));
      setWorkspaceReady(true);
    } else {
      // Logged out, session ended, or a different account: nothing of the previous user stays.
      wipeWorkspace();
      setWorkspaceReady(true);
    }
  }, [workspaceOwner]);

  // Save the workspace for its owner (not before it has been restored, or the defaults would overwrite it).
  useEffect(() => {
    if (!workspaceReady || !ownerRef.current) return;
    writeWorkspace(ownerRef.current, config, pdfMetadata);
  }, [workspaceReady, config, pdfMetadata, workspaceOwner]);

  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [isPlanModalOpen, setIsPlanModalOpen] = useState(false);
  // Plans and the user's real plan come from PlansProvider (one source for every screen).
  // There is no simulated plan: admins test a tier by assigning it to themselves in User Management.
  const { plans: subscriptionPlans, currentPlan } = usePlans();
  const currentPlanId = currentPlan.id;

  const mobileMenuRef = useRef<HTMLDivElement>(null);
  const mobileMenuToggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        isMobileMenuOpen &&
        mobileMenuRef.current &&
        !mobileMenuRef.current.contains(event.target as Node) &&
        (!mobileMenuToggleRef.current || !mobileMenuToggleRef.current.contains(event.target as Node))
      ) {
        setIsMobileMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isMobileMenuOpen]);

  // Helper: check if logged-in user is admin or superadmin
  const isAdmin = (user: any) => {
    const slug = user?.role?.role_slug;
    return slug === 'admin' || slug === 'superadmin';
  };

  // If a non-admin somehow ends up in admin-console view, redirect them back
  useEffect(() => {
    if (viewMode === 'admin-console' && !isAdmin(currentUser)) {
      setViewMode('print-designer');
    }
  }, [currentUser, viewMode]);

  // USER STATS
  const [userStats, setUserStats] = useState<{ total_pages_processed: number; total_paper_saved: number } | null>(null);

  // SUBSCRIPTION & COUPON STATES (plans themselves live in PlansProvider)

  // Fetch User Stats
  useEffect(() => {
    if (authToken) {
      const fetchStats = async () => {
        try {
          const res = await authFetch('/api/users/me/stats');
          if (res.ok) {
            const data = await res.json();
            setUserStats(data);
          }
        } catch (err) {
          console.error("Failed to fetch user stats", err);
        }
      };
      fetchStats();
    } else {
      setUserStats(null);
    }
  }, [authToken, authFetch]);

  const [couponCodes, setCouponCodes] = useState<CouponCode[]>([]);



  const [appliedCoupon, setAppliedCoupon] = useState<CouponCode | null>(null);
  const [subscriptionCoupon, setSubscriptionCoupon] = useState<CouponCode | null>(null);
  const [couponInput, setCouponInput] = useState("");
  const [couponError, setCouponError] = useState<string | null>(null);
  const [couponSuccess, setCouponSuccess] = useState<string | null>(null);

  const handleDiscountVoucherApplied = (coupon: CouponCode) => {
    setSubscriptionCoupon(coupon);
    setIsPlanModalOpen(true);
  };

  // Drop per-user state when the session ends so nothing leaks to the next user.
  useEffect(() => {
    if (!isAuthenticated) {
      setAppliedCoupon(null);
      setSubscriptionCoupon(null);
      setIsPlanModalOpen(false);
      setIsMobileMenuOpen(false);
    }
  }, [isAuthenticated]);

  const activePlanName = currentPlan.name.toUpperCase();

  // Plans can only be changed by a logged-in user; guests log in first, then see the plans.
  const openPlans = () => {
    if (isAuthenticated) {
      setIsPlanModalOpen(true);
    } else {
      openAuthModal({ reason: "Log in to view and change your subscription plan.", onSuccess: () => setIsPlanModalOpen(true) });
    }
  };


  // Apply printing presets
  const handleApplyPreset = (rawPreset: PresetMode | string) => {
    const presetStr = String(rawPreset).toLowerCase();
    let preset = presetStr as PresetMode;
    if (presetStr === "twoup") preset = "twoUp";

    if (preset === "lecture") {
      setConfig({
        ...config,
        preset: "lecture",
        paperSize: "A4",
        pagesPerSheet: 4,
        columns: 2,
        rows: 2,
        duplexMode: "flip-short",
        margin: "compact",
        pageNumbersEnabled: true,
        watermark: {
          type: "text",
          text: "LECTURE EXAM",
          enabled: true,
          opacity: 0.1,
          size: 28,
        },
        layoutFlow: "rows"
      });
    } else if (preset === "booklet") {
      setConfig({
        ...config,
        preset: "booklet",
        paperSize: "A4", // Force A4 for booklet
        pagesPerSheet: 2,
        columns: 2,
        rows: 1,
        duplexMode: "flip-short",
        margin: "standard",
        pageNumbersEnabled: true,
        layoutFlow: "rows"
      });
    } else if (preset === "gate") {
      setConfig({
        ...config,
        preset: "gate",
        pagesPerSheet: 9,
        columns: 3,
        rows: 3,
        duplexMode: "flip-long",
        margin: "none",
        pageNumbersEnabled: true,
        watermark: {
          type: "text",
          text: "GATE HIGH-DENSE",
          enabled: true,
          opacity: 0.08,
          size: 20,
        },
        layoutFlow: "duplex-notes",
      });
    } else if (preset === "exam") {
      setConfig({
        ...config,
        preset: "exam",
        pagesPerSheet: 6,
        columns: 2,
        rows: 3,
        duplexMode: "flip-long",
        margin: "standard",
        pageNumbersEnabled: true,
        watermark: {
          type: "text",
          text: "STUDY NOTES ONLY",
          enabled: true,
          opacity: 0.12,
          size: 32,
        },
        layoutFlow: "rows",
      });
    } else if (preset === "jee") {
      setConfig({
        ...config,
        preset: "jee",
        pagesPerSheet: 6,
        columns: 3,
        rows: 2,
        duplexMode: "flip-long",
        margin: "compact",
        pageNumbersEnabled: true,
        watermark: {
          type: "text",
          text: "JEE/NEET MOCK",
          enabled: true,
          opacity: 0.1,
          size: 24,
        },
        layoutFlow: "duplex-notes",
      });
    } else if (preset === "twoUp") {
      setConfig({
        ...config,
        preset: "twoUp",
        pagesPerSheet: 2,
        columns: 2,
        rows: 1,
        duplexMode: "flip-long",
        margin: "standard",
        pageNumbersEnabled: true,
        watermark: {
          type: "text",
          text: "QUICK PRINT",
          enabled: true,
          opacity: 0.05,
          size: 28,
        },
        layoutFlow: "rows",
      });
    } else {
      setConfig({
        ...config,
        preset: "custom",
      });
    }
  };

  // Safe file loader routine
  const handleUploadPDF = async (file: File) => {
    // A guest logging in keeps the same epoch (their file comes with them); logout or a switch doesn't.
    const uploadEpoch = workspaceEpochRef.current;
    setUploadLoading(true);
    setUploadProgress(0);
    setCompileSuccessText(null);
    try {
      const reader = new FileReader();
      reader.onprogress = (e) => {
        if (e.lengthComputable) {
          setUploadProgress(Math.round((e.loaded / e.total) * 100));
        }
      };
      reader.onload = async (e) => {
        const bytes = e.target?.result as ArrayBuffer;
        if (bytes) {
          try {
            const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });
            const pCount = pdfDoc.getPageCount();
            if (workspaceEpochRef.current !== uploadEpoch) { setUploadLoading(false); return; } // workspace changed hands meanwhile
            
            // Warn early when the file is over the plan's page limit (0 = unlimited).
            if (currentPlan.maxPagesLimit > 0 && pCount > currentPlan.maxPagesLimit) {
              alert(`File Limit Warning: This document has ${pCount} pages, but your plan "${currentPlan.name}" allows ${currentPlan.maxPagesLimit} pages per run. You can preview it, but to download it, choose fewer pages in the page selector or upgrade your plan (Tier: Change in the top bar).`);
            }

            if (workspaceEpochRef.current !== uploadEpoch) { setUploadLoading(false); return; }
            setPdfFileBytes(bytes);
            const owner = ownerRef.current;
            if (owner) savePDFToDB(bytes, owner).catch(err => console.error("Failed to save PDF", err));
            setPdfMetadata({
              name: file.name,
              size: file.size,
              pageCount: pCount,
            });
          } catch (err: any) {
            console.error("Failed to load pdf", err);
            alert("Error loading PDF. File is empty, password-secured, or corrupted. Please double-check.");
          }
        }
        setUploadLoading(false);
      };
      reader.readAsArrayBuffer(file);
    } catch (err) {
      console.error(err);
      setUploadLoading(false);
    }
  };

  /**
   * Automatically designs a beautiful mock study notebook programmatically inside pdf-lib
   * if the student wants to test drive the compiler before uploading their own exam notes.
   */
  const generateMockNotebookBytes = async (): Promise<ArrayBuffer> => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
    
    const colors = [
      rgb(0.95, 0.98, 0.96), // soft green
      rgb(0.96, 0.95, 0.98), // soft purple
      rgb(0.95, 0.96, 0.98), // soft blue
      rgb(0.98, 0.96, 0.95), // soft orange
    ];

    const totalPages = 16;
    for (let i = 1; i <= totalPages; i++) {
      const page = doc.addPage([612, 792]); // Standard USA Letter
      const bgIndex = (i - 1) % colors.length;
      
      // Draw colored backdrop
      page.drawRectangle({
        x: 20,
        y: 20,
        width: 572,
        height: 752,
        color: colors[bgIndex],
        borderColor: rgb(0.85, 0.85, 0.85),
        borderWidth: 1,
      });

      // Draw Academic Mock Title
      page.drawText(`SAMPLE REVISION JOURNAL — NOTES PAGE ${i}`, {
        x: 45,
        y: 720,
        size: 11,
        font: fontBold,
        color: rgb(0.3, 0.3, 0.3),
      });

      // Draw horizontal ruled lines like a paper notebook
      for (let line = 0; line < 18; line++) {
        const lineY = 640 - line * 26;
        page.drawLine({
          start: { x: 45, y: lineY },
          end: { x: 567, y: lineY },
          color: rgb(0.9, 0.9, 0.9),
          thickness: 0.8,
        });

        // Draw some mock curriculum text blocks on every 3rd ruled row
        if (line % 4 === 1) {
          page.drawText(`- Core Formula Definition block ${line + 1}:  F(x) = E [ lim (x -> inf) sum(g_i(t)^2) ]`, {
            x: 55,
            y: lineY + 6,
            size: 8,
            font: font,
            color: rgb(0.4, 0.4, 0.4),
          });
        } else if (line % 4 === 3) {
          page.drawText(`* Revision keyword point ${line * 3}: active recall helps consolidate long term memory.`, {
            x: 55,
            y: lineY + 6,
            size: 8,
            font: font,
            color: rgb(0.4, 0.4, 0.4),
          });
        }
      }

      // Large original page indicator
      page.drawCircle({
        x: 306,
        y: 80,
        size: 24,
        color: rgb(1, 1, 1),
        borderColor: rgb(0.7, 0.7, 0.7),
        borderWidth: 1,
      });

      const labelText = `${i}`;
      const textWidth = fontBold.widthOfTextAtSize(labelText, 12);
      page.drawText(labelText, {
        x: 306 - textWidth / 2,
        y: 75,
        size: 12,
        font: fontBold,
        color: rgb(0.2, 0.2, 0.2),
      });
    }

    const docBytes = await doc.save();
    return docBytes.slice().buffer;
  };

  // Compile and Trigger Save or Print of the final Imposed notes PDF document
  const handleCompileProcess = async (action: 'download' | 'print') => {
    if (!isAuthenticated) {
      // Resume this exact action once the user has logged in (via the ref, so the resumed
      // call sees the post-login render rather than this stale closure).
      openAuthModal({
        reason: action === 'download' ? "Log in to download your imposed PDF." : "Log in to print your imposed PDF.",
        onSuccess: () => compileRef.current(action),
      });
      return;
    }

    // Validate subscription plan page limit before processing (the server checks again).
    const targetPageCount = pdfMetadata ? pdfMetadata.pageCount : 16;
    if (currentPlan.maxPagesLimit > 0 && targetPageCount > currentPlan.maxPagesLimit) {
      alert(`Access Blocked: Your plan "${currentPlan.name}" allows up to ${currentPlan.maxPagesLimit} pages per run, and this file has ${targetPageCount}. Choose fewer pages, or upgrade your plan (Tier: Change in the top bar).`);
      return;
    }

    // Check backend limit and record job
    try {
      const res = await authFetch('/api/jobs/track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pages_processed: targetPageCount,
          preset: config.preset,
          is_unwatermarked: !config.watermark.enabled,
          is_ai_requested: false, // AI costs handled separately
          sheets_saved: Math.max(0, targetPageCount - sheets.length)
        })
      });
      const data = await readJson(res);
      if (!res.ok) {
        // A rejected session is handled by authFetch (logs out and reopens the login modal).
        const sessionRejected = res.status === 401 || /Invalid or Expired Token|Account suspended/i.test(data.error || '');
        if (!sessionRejected) alert(data.error || 'Failed to authorize job');
        return;
      }

      // Update local credit balance
      if (data.remaining_credits !== undefined) {
        updateUser({ credit_balance: data.remaining_credits });
      }
    } catch (err: any) {
      alert(`Backend check failed: ${err.message}`);
      return;
    }

    setImposing(true);
    setCompileSuccessText(null);
    setImposeProgressText("Initializing compiler context...");

    try {
      let targetBytes: ArrayBuffer;

      if (!pdfFileBytes) {
        setImposeProgressText("No custom PDF loaded. Generating high-resolution physical 16-page test notes notebook...");
        // Wait a small bit so they see the progress text
        await new Promise((r) => setTimeout(r, 600));
        targetBytes = await generateMockNotebookBytes();
      } else {
        targetBytes = pdfFileBytes;
      }

      const compiledPdf = await createImposedPDF(targetBytes, config, (progressText) => {
        setImposeProgressText(progressText);
      });

      // Voucher use counts are kept by the server only (the old local "+1" never reached it and
      // made the admin list disagree with the database).

      // Prepare save blob
      const exactBuffer = compiledPdf.slice().buffer;
      const blob = new Blob([exactBuffer], { type: "application/pdf" });
      const blobUrl = URL.createObjectURL(blob);
      
      if (action === 'download') {
        const tempLink = document.createElement("a");
        tempLink.href = blobUrl;
        tempLink.download = pdfMetadata 
          ? `Imposed_${config.pagesPerSheet}up_${pdfMetadata.name}`
          : `Imposed_Demo_Notes_Signature_${config.pagesPerSheet}up.pdf`;
        
        document.body.appendChild(tempLink);
        tempLink.click();
        document.body.removeChild(tempLink);
        URL.revokeObjectURL(blobUrl);

        setCompileSuccessText(
          pdfMetadata 
            ? `Successfully compiled and downloaded "${pdfMetadata.name}" as an optimized ${config.pagesPerSheet}-page plate!`
            : "Successfully compiled and downloaded 16-page Imposed Demo Notebook!"
        );
      } else if (action === 'print') {
        const iframe = document.createElement("iframe");
        iframe.style.display = "none";
        iframe.src = blobUrl;
        document.body.appendChild(iframe);
        iframe.onload = () => {
          iframe.contentWindow?.print();
          // Revoke URL after a safe delay
          setTimeout(() => {
             document.body.removeChild(iframe);
             URL.revokeObjectURL(blobUrl);
          }, 300000); // 5 minutes
        };

        setCompileSuccessText(
          pdfMetadata 
            ? `Successfully compiled and printed "${pdfMetadata.name}" as an optimized ${config.pagesPerSheet}-page plate!`
            : "Successfully compiled and printed 16-page Imposed Demo Notebook!"
        );
      }

      // Refresh User Stats to update global scorecard
      if (authToken) {
        try {
          const resStats = await authFetch('/api/users/me/stats');
          if (resStats.ok) {
            setUserStats(await resStats.json());
          }
        } catch (err) {
          console.error("Failed to update user stats", err);
        }
      }

    } catch (err: any) {
      console.error("Compilation error:", err);
      alert(`Fail during imposition layout compilation: ${err.message || err}`);
    } finally {
      setImposing(false);
    }
  };
  const compileRef = useRef(handleCompileProcess);
  compileRef.current = handleCompileProcess;

  // Reset parameters in one click
  const handleReset = () => {
    setConfig(DEFAULT_CONFIG);
    setPdfFileBytes(null);
    setPdfMetadata(null);
    setCompileSuccessText(null);
    clearPDFFromDB().catch(err => console.error("Failed to clear saved PDF", err));
  };

  // Dynamic on-render plate sheet arrays
  const activePageCount = pdfMetadata ? pdfMetadata.pageCount : 16; // Use 16 pages as interactive default
  const activePages = parsePageSubset(config.selectedPages, activePageCount);
  const sheets = generateSheetLayout(activePages, config);

  return (
    <div className="min-h-screen bg-slate-50 text-gray-800 flex flex-col antialiased">
      {/* 1. BRAND HEADER */}
      <header className="h-14 bg-white border-b border-slate-200 flex items-center justify-between px-4 sm:px-6 shrink-0 z-30 shadow-xs" id="brand_header">
        <div className="flex items-center gap-3">
          <img src="/watermark.png" alt="Indocreonix Logo" className="h-10 w-auto object-contain drop-shadow-sm scale-110 -ml-1" />
          <div>
            <h1 className="text-sm sm:text-base font-extrabold tracking-tight text-slate-800 flex items-center gap-1.5">
              DuplexPro <span className="text-indigo-500 font-medium text-xs">v2.1</span>
            </h1>
            <p className="text-[9px] text-indigo-600 font-bold font-mono tracking-wider -mt-0.5">
              HIGH DENSITY REVISION LAYOUTS
            </p>
          </div>
        </div>

        {/* Desktop View Action Panel */}
        <div className="hidden sm:flex items-center gap-3 w-auto justify-end">
          {isAuthenticated ? (
            <span className="inline-flex text-[10px] text-amber-700 bg-amber-100 px-2 py-0.5 rounded font-bold">
              ⚡ {currentUser?.credit_balance || 0} Credits
            </span>
          ) : null}
          <button
            onClick={openPlans}
            className="flex items-center gap-2 px-3 py-1 bg-slate-100 hover:bg-slate-200 transition-colors rounded-full text-[10px] font-semibold text-slate-600 font-mono cursor-pointer"
          >
            {isAuthenticated ? (
              <>
                Tier: <span className="text-indigo-600 font-bold">{activePlanName}</span>
                <span className="ml-1 text-[9px] bg-indigo-100 text-indigo-700 px-1.5 py-0.5 rounded uppercase tracking-wider font-bold">
                  Change
                </span>
              </>
            ) : (
              <span className="text-indigo-600 font-bold">VIEW PLANS</span>
            )}
          </button>
          {isAuthenticated && authToken && <NotificationsPanel authToken={authToken} />}
          {isAuthenticated ? (
            <UserMenu planName={activePlanName} onChangePlan={openPlans} />
          ) : authLoading && authToken ? (
            <span className="flex items-center gap-1.5 text-xs text-slate-400" aria-live="polite">
              <Loader2 size={14} className="animate-spin" /> Checking session…
            </span>
          ) : (
            <button onClick={() => openAuthModal()} className="text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 px-3 py-1.5 rounded-lg cursor-pointer">Login</button>
          )}
          <button
            onClick={handleReset}
            className="flex items-center gap-1.5 text-xs text-slate-600 hover:text-slate-950 transition-all bg-slate-100 p-1.5 px-3 rounded-lg border border-slate-200 cursor-pointer text-[11px]"
          >
            <RotateCcw size={11} />
            Reset
          </button>
        </div>

        {/* Mobile View Toggle */}
        <div className="flex sm:hidden items-center gap-2">
          {isAuthenticated && authToken && <NotificationsPanel authToken={authToken} />}
          {isAuthenticated ? (
            <button
              ref={mobileMenuToggleRef}
              onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)}
              aria-expanded={isMobileMenuOpen}
              aria-label="Account menu"
              className="flex items-center gap-1 p-1.5 bg-slate-100 hover:bg-slate-200 rounded-full text-slate-700 cursor-pointer transition-colors border border-slate-200/60"
            >
              <CircleUser size={18} className="text-indigo-600" />
              {isMobileMenuOpen ? <X size={14} className="text-slate-500 mr-0.5" /> : <ChevronDown size={14} className="text-slate-500 mr-0.5" />}
            </button>
          ) : authLoading && authToken ? (
            <Loader2 size={16} className="animate-spin text-slate-400" aria-label="Checking session" />
          ) : (
            <button onClick={() => openAuthModal()} className="text-[10px] font-bold bg-indigo-100 text-indigo-700 px-3 py-1.5 rounded-full cursor-pointer">
              Login
            </button>
          )}
        </div>
      </header>

      {/* Mobile Dropdown Menu */}
      {isMobileMenuOpen && (
        <div ref={mobileMenuRef} className="sm:hidden bg-white border-b border-slate-200 p-4 flex flex-col gap-3 shadow-xl z-50 absolute w-full left-0 top-[56px] animate-fade-in">
          {isAuthenticated && currentUser ? (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2 border-b border-slate-100 pb-2">
                <div className="bg-indigo-100 p-2 rounded-full text-indigo-700"><User size={16}/></div>
                <div className="flex flex-col min-w-0">
                  <span className="text-sm text-slate-800 font-bold truncate">{displayNameOf(currentUser)}</span>
                  <span className="text-[11px] text-slate-500 truncate">{currentUser.email}</span>
                  {isAdmin(currentUser) && (
                    <span className="text-[9px] text-amber-700 font-bold uppercase tracking-wider mt-0.5">Administrator</span>
                  )}
                </div>
              </div>
              <div className="flex justify-between items-center bg-slate-50 p-2.5 rounded-lg">
                 <span className="text-xs font-bold text-slate-600">Credits Remaining</span>
                 <span className="text-xs font-bold text-amber-700">⚡ {currentUser?.credit_balance || 0}</span>
              </div>
              <button 
                onClick={() => {setIsMobileMenuOpen(false); openPlans();}}
                className="flex w-full justify-between items-center bg-slate-50 hover:bg-slate-100 transition-colors p-2.5 rounded-lg cursor-pointer"
              >
                 <span className="text-xs font-bold text-slate-600">Current Plan</span>
                 <div className="flex items-center gap-2">
                   <span className="text-xs font-bold text-indigo-600">{activePlanName}</span>
                   <span className="text-[10px] bg-indigo-100 text-indigo-700 px-2 py-1 rounded-md font-bold">Change</span>
                 </div>
              </button>
              <div className="flex gap-2 mt-2">
                <button
                  onClick={() => { setIsMobileMenuOpen(false); handleReset(); }}
                  className="flex-1 flex justify-center items-center gap-1.5 text-xs text-slate-600 hover:text-slate-900 bg-slate-100 p-2.5 rounded-lg font-bold"
                >
                  <RotateCcw size={14} /> Reset UI
                </button>
                <button 
                  onClick={() => { setIsMobileMenuOpen(false); logout(); setViewMode('print-designer'); }}
                  className="flex-1 text-xs text-red-600 hover:bg-red-50 bg-white border border-red-200 p-2.5 rounded-lg font-bold uppercase cursor-pointer text-center"
                >
                  Logout
                </button>
              </div>
            </div>
          ) : (
            <button onClick={() => {setIsMobileMenuOpen(false); openAuthModal();}} className="w-full bg-indigo-600 text-white text-sm font-bold p-2.5 rounded-lg text-center">Login to your account</button>
          )}
        </div>
      )}

      {/* 2. TAB TOGGLE NAVIGATION STRIP */}
      <div className="bg-slate-100 border-b border-slate-200/60 p-2.5 flex justify-center sticky top-0 z-20 shadow-xs">
        <div className="bg-white p-1 rounded-xl shadow-xs border border-slate-200 flex flex-wrap gap-1 items-center justify-center">
          <button
            onClick={() => setViewMode("print-designer")}
            className={`p-2 px-5 rounded-lg text-xs font-bold uppercase tracking-wider flex items-center gap-2 transition-all cursor-pointer ${
              viewMode === "print-designer"
                ? "bg-indigo-650 bg-indigo-600 text-white shadow-xs"
                : "text-slate-600 hover:text-slate-905 hover:bg-slate-50"
            }`}
          >
            <Printer size={14} />
            Revision Print Studio
          </button>
          
          {isAdmin(currentUser) && (
            <button
              onClick={() => setViewMode("admin-console")}
              className={`p-2 px-5 rounded-lg text-xs font-bold uppercase tracking-wider flex items-center gap-2 transition-all cursor-pointer ${
                viewMode === "admin-console"
                  ? "bg-indigo-650 bg-indigo-600 text-white shadow-xs"
                  : "text-slate-600 hover:text-slate-905 hover:bg-slate-50"
              }`}
            >
              <ShieldAlert size={14} />
              System Admin Console
              <span className="text-[9px] bg-amber-100 text-amber-700 font-bold px-1.5 py-0.5 rounded-full font-mono">
                Plans / Coupons
              </span>
            </button>
          )}
        </div>
      </div>

      {/* 3. CORE CONTENT LAYER */}
      {viewMode === "admin-console" && isAdmin(currentUser) ? (
        <div className="flex-1 w-full max-w-7xl mx-auto p-4 sm:p-6 animate-fade-in">
          <AdminPanel
            couponCodes={couponCodes}
            setCouponCodes={setCouponCodes}
            authToken={authToken}
          />
        </div>
      ) : (
        <main className="flex-1 w-full max-w-7xl mx-auto p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start animate-fade-in">
          {/* COMPILER STATUS STRIP BANNER */}
          {compileSuccessText && (
            <div className="col-span-12 bg-emerald-50 border border-emerald-100 p-4 rounded-2xl flex items-start gap-3.5 shadow-sm animate-fade-in mb-2">
              <CheckCircle2 size={18} className="text-emerald-500 shrink-0 mt-0.5" />
              <div className="text-xs">
                <p className="font-semibold text-emerald-900">Success!</p>
                <p className="text-emerald-700 mt-0.5">{compileSuccessText}</p>
              </div>
            </div>
          )}

          {/* --- LEFT HAND SIDE: CONTROLS & SETTINGS (Col span 5/12) --- */}
          <div className="col-span-12 lg:col-span-5 flex flex-col gap-6" id="app_controls_column">
            {/* CONTROL SETTINGS WRAPPER */}
            <ControlPanel
              config={config}
              onChangeConfig={setConfig}
              pdfMetadata={pdfMetadata}
              onUploadPDF={handleUploadPDF}
              loading={uploadLoading}
              uploadProgress={uploadProgress}
              onApplyPreset={handleApplyPreset}
              watermarkLocked={!currentPlan.allowsWatermarkRemoval}
            />
            
            <PdfPreview pdfFileBytes={pdfFileBytes} />
            <HistoryPanel authToken={authToken} />


          </div>

          {/* --- RIGHT HAND SIDE: VISUAL PLATING & COST STATS (Col span 7/12) --- */}
          <div className="col-span-12 lg:col-span-7 flex flex-col gap-6" id="app_visualizer_column">
            {/* PRIMARY DOWNLOAD RENDER BUTTON TRIGGER */}
            <div className="bg-white rounded-2xl border border-gray-100 p-5 shadow-xs flex flex-col gap-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h3 className="text-xs font-bold text-gray-900">Generate Printed Matter</h3>
                  <p className="text-[10px] text-gray-500 mt-0.5">
                    {pdfMetadata 
                      ? "Saves all changes and starts compilation of your uploaded notes PDF"
                      : "Uses our simulated 16-page revision notebook to test download instant impositions!"}
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <button
                    onClick={() => handleCompileProcess('download')}
                    disabled={imposing || !!(currentUser && currentUser.credit_balance < ((pdfMetadata?.pageCount || 16) + (!config.watermark.enabled ? 50 : 0)))}
                    className="bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-indigo-500/80 p-3 px-6 rounded-xl font-bold text-xs flex-1 flex items-center justify-center gap-2 cursor-pointer transition-all shadow-md active:scale-95 animate-fade-in"
                  >
                    {imposing ? (
                      <>
                        <Loader2 size={14} className="animate-spin" />
                        Compiling...
                      </>
                    ) : (
                      <>
                        <Download size={14} />
                        Download
                        <span className="bg-indigo-800 text-indigo-100 px-1.5 py-0.5 rounded text-[10px]">
                          (-{(pdfMetadata?.pageCount || 16) + (!config.watermark.enabled ? 50 : 0)} C)
                        </span>
                      </>
                    )}
                  </button>

                  <button
                    onClick={() => handleCompileProcess('print')}
                    disabled={imposing || !!(currentUser && currentUser.credit_balance < ((pdfMetadata?.pageCount || 16) + (!config.watermark.enabled ? 50 : 0)))}
                    className="bg-emerald-600 text-white hover:bg-emerald-700 disabled:bg-emerald-500/80 p-3 px-6 rounded-xl font-bold text-xs flex-1 flex items-center justify-center gap-2 cursor-pointer transition-all shadow-md active:scale-95 animate-fade-in"
                  >
                    {imposing ? (
                      <>
                        <Loader2 size={14} className="animate-spin" />
                        Compiling...
                      </>
                    ) : (
                      <>
                        <Printer size={14} />
                        Print directly
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Midnight Cram-Pack CTA */}
              {currentUser && currentUser.credit_balance < ((pdfMetadata?.pageCount || 16) + (!config.watermark.enabled ? 50 : 0)) && (
                <div className="bg-rose-50 border border-rose-200 rounded-xl p-4 flex items-center justify-between animate-fade-in">
                  <div>
                    <p className="text-xs font-bold text-rose-800">⚠️ Out of Credits?</p>
                    <p className="text-[10px] text-rose-600 mt-0.5">You don't have enough credits for this export.</p>
                  </div>
                  <button 
                    onClick={async () => {
                      alert("Online payments are currently disabled. Please contact your administrator to purchase credits or redeem an Admin Voucher.");
                    }}
                    className="bg-rose-600 hover:bg-rose-700 text-white text-[10px] font-bold px-3 py-2 rounded-lg transition-colors cursor-pointer"
                  >
                    Get Midnight Cram-Pack (+150 for ₹39)
                  </button>
                </div>
              )}
            </div>

            {/* COMPILING PROGRESS LOADER */}
            {imposing && (
              <div className="bg-slate-900 text-white border border-slate-800 rounded-2xl p-5 shadow-inner flex items-center gap-4.5 animate-pulse">
                <Loader2 size={18} className="text-indigo-500 animate-spin shrink-0" />
                <div className="min-w-0 flex-1">
                  <span className="text-[10px] font-bold text-indigo-400 block font-mono uppercase tracking-wider">
                    Imposition Engine Active
                  </span>
                  <p className="text-xs text-slate-300 mt-1 truncate">{imposeProgressText}</p>
                </div>
              </div>
            )}

            {/* DUPLEX GRID PLAN PREVIEWER */}
            <PreviewGrid 
              sheets={sheets}
              config={config}
              pdfThumbnails={pdfThumbnails}
            />

            {/* COST ESTIMATES PANEL */}
            <CostEstimator
              originalPageCount={activePageCount}
              printedSheetCount={sheets.length}
              config={config}
              subscriptionPlans={subscriptionPlans}
              currentPlanId={currentPlanId}
              appliedCoupon={appliedCoupon}
              setAppliedCoupon={setAppliedCoupon}
              couponCodes={couponCodes}
              currentUser={currentUser}
              userStats={userStats}
              onDiscountVoucherApplied={handleDiscountVoucherApplied}
            />
          </div>
        </main>
      )}

      {/* 4. PHYSICAL APPLET FOOTER */}
      <CinematicFooter />

      {isPlanModalOpen && isAuthenticated && authToken && (
        <PlanSelectionModal
          plans={subscriptionPlans}
          currentPlanId={currentPlanId}
          authToken={authToken}
          subscriptionCoupon={subscriptionCoupon}
          onClose={() => {
             setIsPlanModalOpen(false);
             setSubscriptionCoupon(null);
          }}
          onPlanSelected={() => {
            void refreshUser(); // the new subscription comes back with the user; the tier follows it
            setIsPlanModalOpen(false);
            setSubscriptionCoupon(null);
          }}
        />
      )}

      {/* Floating Help Button */}
      <div className="fixed bottom-6 right-6 z-50 flex flex-col items-end animate-fade-in">
        <button
          onClick={() => setShowHelp(true)}
          className="bg-indigo-600 hover:bg-indigo-700 text-white p-3.5 rounded-full shadow-lg shadow-indigo-600/30 flex items-center justify-center transition-transform hover:scale-110 active:scale-95 cursor-pointer"
          aria-label="Help"
        >
          <HelpCircle size={24} />
        </button>
      </div>

      {showHelp && <HelpModal onClose={() => setShowHelp(false)} />}

      {/* Agentation — dev-only UI annotation tool for AI agents */}
      {process.env.NODE_ENV === "development" && <Agentation />}
    </div>
  );
}
