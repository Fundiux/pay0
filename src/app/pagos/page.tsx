"use client";

import ReceiptEvidenceSummary from "@/components/pagos/ReceiptEvidenceSummary";
import { beginOperationTiming } from "@/lib/operationTiming";

import { isSystemNote, noteAuthorLabel } from "@/lib/notePresentation";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { correctPagoReceiptSemanticField, parsePagoReceiptPdfFile, receiptResolvedOperationTypeKey, receiptCanResumeRegisteredUpload, receiptCanReviewRegisteredIdentity, receiptIdentitySelections, type ReceiptCorrectionField } from "@/services/pagoReceipt";
import { automaticReceiptPayload, automaticReceiptMissing } from "@/lib/receiptAutomaticRegistration";
import { receiptOperationPreferenceKey, receiptOperationChoices, validReceiptOperationPreference, assertReceiptActorContext, type ReceiptActorContext } from "@/lib/receiptOperationPreference";
import { automaticPaymentReviewMessage } from "@/lib/automaticPaymentReview";
import { useLiveOperationRows } from "@/lib/useLiveOperationRows";
import { operationDiscoverySeed, operationBelongsToScope, type OperationDiscoverySeed } from "@/lib/liveOperationRows";
import { useSearchParams } from "next/navigation";
import { collection, doc, getDoc, onSnapshot, orderBy, query, where, type Query, type DocumentData } from "firebase/firestore";
import {
  Ban,
  ChevronDown,
  ChevronUp,
  Link2,
  Eye,
  MessageSquarePlus,
  Search,
  Send,
  ShieldCheck,
  Plus,
  X,
} from "lucide-react";

import { auth, db } from "@/lib/firebaseClient";
import { usePagoNotes, pagoNoteDisplayDate } from "@/lib/usePagoNotes";
import { useAuth } from "@/lib/auth";
import { useUserProfile } from "@/lib/useUserProfile";
import { normalizeRole, isSuperAdmin, isAdmin, isOperador } from "@/lib/roles";
import { useModuleAccess } from "@/lib/useModuleAccess";
import {
  addPagoNota,
  applyPagoToSolicitudesAtomic,
  changePagoStatus,
  createPago,
  listPagos,
  createPagoApplicationIdempotencyKey,
  executePagoApplicationIqPlan,
  diagnosePagoApplicationIqMethods,
  preparePagoApplicationIqPlan,
  resumePagoApplicationIqPlan,
} from "@/services/pagos";
import { listCompanies } from "@/services/companies";
import { listScopedClients } from "@/services/clients";
import DateScopeBar from "@/components/DateScopeBar";
import { useGlobalLoading } from "@/components/GlobalLoading";
import UiSelect from "@/components/UiSelect";
import PagoDocsModal from "@/components/PagoDocsModal";
import PagoApplicationIqFlowModal from "@/components/PagoApplicationIqFlowModal";
import { uploadPagoDoc } from "@/lib/uploadPagoDoc";
import { CustomRange, DateScopeMode, getScopeRange, isTsWithinRange, shiftBaseDate } from "@/lib/dateScope";
import { PaymentRelationIndicator } from "@/components/PaymentRelationIndicator"; // H4-D67-A1B_RELATION_COLUMN
import { getAuthorizedDocumentDownloadUrl } from "@/services/authorizedDocuments";
import RecordCreatorFilter from "@/components/RecordCreatorFilter";
import PagosSinSolicitudPanel from "@/components/pagos/PagosSinSolicitudPanel";
import CompactBalanceCells from "@/components/CompactBalanceCells";
import { recordCreatorLabel, type RecordCreatorOption } from "@/lib/recordCreator";

function money2(value: any) {
  let raw = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    // Teclados con coma decimal (p. ej. "1500,50") se leen como decimal; "1,500" sigue siendo miles.
    raw = /^\d+,\d{1,2}$/.test(trimmed) ? trimmed.replace(",", ".") : trimmed.replace(/,/g, "");
  }
  const num = Number(raw || 0);
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function toCurrency(value: any) {
  return money2(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function normalizeMoneyInput(value: any) {
  let text = String(value ?? "")
    .replace(/,/g, "")
    .replace(/[^\d.]/g, "");

  if (!text) return "";

  const firstDot = text.indexOf(".");
  if (firstDot >= 0) {
    text =
      text.slice(0, firstDot + 1) +
      text.slice(firstDot + 1).replace(/\./g, "");
  }

  if (text.startsWith(".")) {
    text = "0" + text;
  }

  const hasDot = text.includes(".");
  const parts = text.split(".");
  const integerPart = (parts[0] || "0").replace(/^0+(?=\d)/, "") || "0";
  const decimalPart = hasDot ? (parts[1] || "").slice(0, 2) : "";

  return hasDot ? `${integerPart}.${decimalPart}` : integerPart;
}

function formatMoneyInput(value: any) {
  const normalized = normalizeMoneyInput(value);
  if (!normalized) return "";

  const hasDot = normalized.includes(".");
  const parts = normalized.split(".");
  const integerPart = Number(parts[0] || 0).toLocaleString("en-US", {
    maximumFractionDigits: 0,
  });
  const decimalPart = hasDot ? ((parts[1] || "") + "00").slice(0, 2) : "00";

  return `${integerPart}.${decimalPart}`;
}

function tsToDateText(value: any) {
  if (value?.seconds) {
    return new Date(value.seconds * 1000).toLocaleDateString();
  }
  return "---";
}

function tsToDateTimeText(value: any) {
  if (value?.seconds) {
    return new Date(value.seconds * 1000).toLocaleString();
  }
  return "Ahora";
}

function normalizeText(value: any) {
  return String(value || "").trim().toLowerCase();
}

function parseMoneyInput(value: any) {
  return normalizeMoneyInput(value).replace(/,/g, "");
}

function statusClass(status: string) {
  const map: Record<string, string> = {
    REGISTRADO: "bg-slate-500/10 text-slate-300 border-slate-500/20",
    CONCILIACION_PENDIENTE: "bg-amber-500/10 text-amber-300 border-amber-500/20 animate-pulse",
    CONCILIADO: "bg-sky-500/10 text-sky-300 border-sky-500/20",
    APLICADO_PARCIAL: "bg-violet-500/10 text-violet-300 border-violet-500/20",
    APLICADO_TOTAL: "bg-emerald-500/10 text-emerald-300 border-emerald-500/20",
    RECHAZADO: "bg-rose-500/10 text-rose-300 border-rose-500/20",
    CANCELADO: "bg-red-500/10 text-red-300 border-red-500/20",
  };

  return map[String(status || "").toUpperCase()] || "bg-white/5 text-slate-300 border-white/10";
}

function aplicacionStatusLabel(a: any) {
  const solicitudStatus = String(a?.solicitudStatus || "").toUpperCase();

  if (solicitudStatus === "COMPLETADA") {
    return "LIQUIDADO";
  }

  return "APLICADO";
}

function aplicacionStatusClass(a: any) {
  const solicitudStatus = String(a?.solicitudStatus || "").toUpperCase();

  if (solicitudStatus === "COMPLETADA") {
    return "border-emerald-500/20 bg-emerald-500/10 text-emerald-300";
  }

  return "border-sky-500/20 bg-sky-500/10 text-sky-300";
}

function clientLabel(client: any) {
  return String(
    client?.nombre ||
    client?.clienteNombre ||
    client?.name ||
    client?.razonSocial ||
    client?.alias ||
    client?.id ||
    "Cliente"
  );
}

function matchSolicitudWithCliente(s: any, clienteId: string, clienteNombre: string) {
  const byId =
    String(s?.clienteId || "").trim() &&
    String(s?.clienteId || "").trim() === String(clienteId || "").trim();

  const byName =
    normalizeText(s?.clienteNombre) &&
    normalizeText(clienteNombre) &&
    normalizeText(s?.clienteNombre) === normalizeText(clienteNombre);

  return !!byId || !!byName;
}

function getSolicitudPendiente(s: any) {
  const monto = money2(s?.monto || 0);
  const abonado = money2(s?.totalAbonado || 0);
  return money2(Math.max(0, monto - abonado));
}

function isSolicitudTerminal(s: any) {
  const status = String(s?.status || "").toUpperCase();
  return [
    "RECHAZADA",
    "RECHAZADO",
    "CANCELADA",
    "CANCELADO",
    "ELIMINADA",
    "ELIMINADO"
  ].includes(status);
}

function NoteBubble({ note, myUid }: any) {
  const isMine = !isSystemNote(note) && String(note?.createdBy || "") === String(myUid || "");
  const wrapper = isMine ? "justify-end" : "justify-start";
  const bubble = isMine
    ? "bg-sky-500/15 border-sky-500/20 text-slate-100"
    : "bg-white/5 border-white/10 text-slate-100";



  return (
    <div className={`flex ${wrapper}`}>
      <div className={`max-w-[80%] rounded-2xl border px-4 py-3 ${bubble}`}>
        <div className={`mb-1 text-[11px] ${isMine ? "text-sky-300 text-right" : "text-slate-400 text-left"}`}>
          {noteAuthorLabel(note)}
        </div>
        <div className="whitespace-pre-wrap text-sm">{note?.text || "-"}</div>
        <div className={`mt-2 text-[10px] ${isMine ? "text-right text-sky-200/70" : "text-left text-slate-500"}`}>
          {pagoNoteDisplayDate(note?.displayDate)?.toLocaleString() || "Sin fecha"}
        </div>
      </div>
    </div>
  );
}


function getPagoFolio(p: any) {
  return String(p?.folio || p?.referenceFolio || p?.pagoFolio || 'Sin folio');
}
function getTodayDateInputValue() {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}
// IQ2G_H4_D43D_PAGOS_IQ_HELPERS
function getPagoIqFolio(p: any) {
  return String(
    p?.iqDepositFolio ||
    p?.iqDepositId ||
    p?.iqPagoDepositFolio ||
    p?.iqPagoDepositId ||
    ""
  ).trim() || "---";
}

// H4_D85_A10_A36_PAY0_IQ_FOLIO_LINK_VISIBILITY
function getSolicitudIqFolioVisible(s: any) {
  const direct = String(
    s?.solicitudIqFolio ||
    s?.iqInvoiceFolio ||
    s?.iqFolio ||
    ""
  ).trim();

  if (/^\d{3,20}$/.test(direct)) return direct;

  const attempts = Array.isArray(s?.iqAttempts)
    ? s.iqAttempts
    : [];

  const activeAttempt = [...attempts]
    .reverse()
    .find((attempt: any) => {
      const folio = String(
        attempt?.solicitudIqFolio ||
        attempt?.iqInvoiceFolio ||
        attempt?.iqFolio ||
        ""
      ).trim();

      return /^\d{3,20}$/.test(folio);
    });

  return String(
    activeAttempt?.solicitudIqFolio ||
    activeAttempt?.iqInvoiceFolio ||
    activeAttempt?.iqFolio ||
    ""
  ).trim();
}

function isPagoIqLinked(p: any) {
  return getPagoIqFolio(p) !== "---";
}

function getPagoIqStatus(p: any) {
  if (p?.iqApplicable === false) return "No aplica";
  return String(
    p?.iqDepositReconciliationStatus ||
    p?.iqPagoDepositReconciliationStatus ||
    p?.iqDepositStatus ||
    p?.iqPagoDepositStatus ||
    p?.iqDepositCreationStatus ||
    ""
  ).trim() || "---";
}

function getIqFlowStage(planResult: any) {
  const status = String(planResult?.status || "").toUpperCase();
  const executionStatus = String(planResult?.iqExecutionStatus || "").toUpperCase();

  if (status === "IQ_APPLIED" || executionStatus === "SUCCEEDED") return "SUCCEEDED";
  if (["IQ_REJECTED_REVIEW_REQUIRED", "IQ_UNKNOWN_REVIEW_REQUIRED"].includes(status)) return "REVIEW_REQUIRED";
  if (["REJECTED_REVIEW_REQUIRED", "UNKNOWN_REVIEW_REQUIRED"].includes(executionStatus)) return "REVIEW_REQUIRED";
  if (status === "IQ_IN_PROGRESS" || executionStatus === "IN_PROGRESS") return "IN_PROGRESS";
  if (executionStatus === "FAILED_SAFE") return "FAILED_SAFE";
  return "READY";
}

function isIqPaymentApplicationBlocking(pago: any) {
  const status = String(pago?.iqPaymentApplicationStatus || "").toUpperCase();
  const executionStatus = String(pago?.iqPaymentApplicationExecutionStatus || "").toUpperCase();
  return [
    "PAY0_APPLIED_PENDING_IQ_PLAN",
    "PREVALIDATED",
    "IQ_IN_PROGRESS",
    "IQ_REJECTED_REVIEW_REQUIRED",
    "IQ_UNKNOWN_REVIEW_REQUIRED",
  ].includes(status) || [
    "NOT_EXECUTED",
    "IN_PROGRESS",
    "FAILED_SAFE",
    "REJECTED_REVIEW_REQUIRED",
    "UNKNOWN_REVIEW_REQUIRED",
  ].includes(executionStatus) && status !== "IQ_APPLIED";
}

export default function PagosPage({ matCreateOnly = false, onMatClose }: { matCreateOnly?: boolean; onMatClose?: () => void } = {}) {
  const searchParams = useSearchParams();
  const { user } = useAuth();
  const { profile } = useUserProfile();
  const globalLoading = useGlobalLoading();
  const { modules, canAccess: canViewPagos } = useModuleAccess(profile, "pagos", "view");

  const canCreatePagos = !!modules?.pagos?.create;
  const canConciliatePagos = !!modules?.pagos?.conciliate;
  const canCancelPagos = !!modules?.pagos?.cancel;
  const canApplyPagos = !!modules?.pagos?.create || !!modules?.pagos?.conciliate;
  const canManagePagoDocs = !!modules?.pagos?.uploadDocs;
  const role = normalizeRole((profile as any)?.role);
  const canViewIqFolios = isSuperAdmin(role);

  const rootId = (profile as any)?.rootId || user?.uid;
  const myUid = user?.uid || "";

  const [mode, setMode] = useState<DateScopeMode>("day");
  const [baseDate, setBaseDate] = useState(new Date());
  const [customRange, setCustomRange] = useState<CustomRange>({});

  const [pagos, setPagos] = useState<any[]>([]);
  const [clientes, setClientes] = useState<any[]>([]);
  const [companies, setCompanies] = useState<any[]>([]);
  const [solicitudes, setSolicitudes] = useState<any[]>([]);
  const [pagoAplicaciones, setPagoAplicaciones] = useState<any[]>([]);
  const [applicationComplementDocs, setApplicationComplementDocs] = useState<any[]>([]);
  const [downloadingComplementId, setDownloadingComplementId] = useState("");
  const [loadingPagos, setLoadingPagos] = useState(true);
  const [loadingMorePagos, setLoadingMorePagos] = useState(false);
  const [hasMorePagos, setHasMorePagos] = useState(false);
  const [pagoCursor, setPagoCursor] = useState<{ seconds: number; nanoseconds: number; id: string } | null>(null);

  const [filter, setFilter] = useState("");
  const [creatorUid, setCreatorUid] = useState("");
  const [creatorOptions, setCreatorOptions] = useState<RecordCreatorOption[]>([]);
  const pagosRequestSeq = useRef(0);
  const [sortConfig, setSortConfig] = useState({ key: "createdAt", dir: "desc" });

  const [openNewPago, setOpenNewPago] = useState(false);
  const matEmbedRef = useRef(false);
  const matFormHasOpenedRef = useRef(false);
  useEffect(() => {
    if (openNewPago && (matEmbedRef.current || matCreateOnly)) matFormHasOpenedRef.current = true;
    else if (!openNewPago && matFormHasOpenedRef.current && (matEmbedRef.current || matCreateOnly)) {
      matFormHasOpenedRef.current = false;
      if (matCreateOnly) onMatClose?.();
      else window.parent.postMessage("pay0:mat-form-close", window.location.origin);
    }
  }, [openNewPago, matCreateOnly, onMatClose]);
  const [selectedClientId, setSelectedClientId] = useState("");
  const [selectedCompanyId, setSelectedCompanyId] = useState("");
  const [selectedOperationTypeKey, setSelectedOperationTypeKey] = useState("");
  const [operationTypes, setOperationTypes] = useState<any[]>([]);
  const [operationTypesLoaded, setOperationTypesLoaded] = useState(false);
  const [receiptDefault, setReceiptDefault] = useState({ scope: "", key: "" });
  const receiptPreferenceScope = receiptOperationPreferenceKey(String(rootId || ""), myUid);
  const receiptContextRef = useRef<ReceiptActorContext>({ scope: receiptPreferenceScope, uid: myUid, epoch: 0 });
  if (receiptContextRef.current.scope !== receiptPreferenceScope || receiptContextRef.current.uid !== myUid)
    receiptContextRef.current = { scope: receiptPreferenceScope, uid: myUid, epoch: receiptContextRef.current.epoch + 1 };
  const receiptContextEpoch = receiptContextRef.current.epoch;
  const receiptTypeChoices = receiptOperationChoices(operationTypes, String(rootId || ""));
  const receiptDefaultKey = operationTypesLoaded && receiptDefault.scope === receiptPreferenceScope ? validReceiptOperationPreference(receiptDefault.key, receiptTypeChoices) : "";
  useEffect(() => {
    setReceiptDefault({ scope: receiptPreferenceScope, key: "" });
    if (!receiptPreferenceScope || !operationTypesLoaded) return;
    try {
      const saved = localStorage.getItem(receiptPreferenceScope);
      const key = validReceiptOperationPreference(saved, receiptOperationChoices(operationTypes, String(rootId || "")));
      if (saved && !key) localStorage.removeItem(receiptPreferenceScope);
      setReceiptDefault({ scope: receiptPreferenceScope, key });
    } catch { /* Browser storage may be unavailable; no implicit default. */ }
  }, [receiptPreferenceScope, operationTypesLoaded, operationTypes, rootId]);
  const [montoTotal, setMontoTotal] = useState("");
  const [isMontoTotalFocused, setIsMontoTotalFocused] = useState(false);
  const [fechaPago, setFechaPago] = useState(() => getTodayDateInputValue());
  const [paymentTime, setPaymentTime] = useState("12:00:00");
  const [moneda, setMoneda] = useState("MXN");
  const [paymentForm, setPaymentForm] = useState("03");
  const [notaInicial, setNotaInicial] = useState("");
  const [receiptLearningSignals, setReceiptLearningSignals] = useState<Record<string, string>>({});
  const [comprobantePagoFile, setComprobantePagoFile] = useState<File | null>(null);
  const [comprobantePagoDragActive, setComprobantePagoDragActive] = useState(false);
  const [isPagoPageDragging, setIsPagoPageDragging] = useState(false);
  const [receiptBatchOpen, setReceiptBatchOpen] = useState(false);
  const [receiptBatchBusy, setReceiptBatchBusy] = useState(false);
  const [receiptBatchCreating, setReceiptBatchCreating] = useState(false);
  const [receiptBatchItems, setReceiptBatchItems] = useState<any[]>([]);
  useEffect(() => { setReceiptBatchItems([]); setReceiptBatchOpen(false); setReceiptBatchBusy(false); setReceiptBatchCreating(false); setIsPagoPageDragging(false); }, [receiptContextEpoch]);
  function assertReceiptItemCurrent(item: any) { assertReceiptActorContext(item?.receiptContext, receiptContextRef.current, auth.currentUser?.uid); }
  function receiptItemIsCurrent(item: any) { try { assertReceiptItemCurrent(item); return true; } catch { return false; } }
  const clientesRef = useRef<any[]>([]);

  const [saving, setSaving] = useState(false);
  const [actionId, setActionId] = useState("");
  const [pageMsg, setPageMsg] = useState("");
  const [confirmAction, setConfirmAction] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    onConfirm: () => Promise<void> | void;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const [notesFor, setNotesFor] = useState<any>(null);
  const notesState = usePagoNotes(myUid || "", rootId || "", notesFor?.id, canViewPagos);
  const [newNote, setNewNote] = useState("");
  const [noteSending, setNoteSending] = useState(false);

  const [applyFor, setApplyFor] = useState<any>(null);
  const applyRequestKeyRef = useRef("");
  const [pendingOpenPagoId, setPendingOpenPagoId] = useState("");
  const [applyAmounts, setApplyAmounts] = useState<Record<string, string>>({});
  const [iqFlow, setIqFlow] = useState<any>(null);
  const [iqFlowOpen, setIqFlowOpen] = useState(false);
  const [iqFlowBusy, setIqFlowBusy] = useState(false);
  const [iqHumanConfirmed, setIqHumanConfirmed] = useState(false);
  const iqFlowActionRef = useRef(false);
  const [viewAplicacionesFor, setViewAplicacionesFor] = useState<any>(null);
  const [pagoDocsFor, setPagoDocsFor] = useState<any>(null);
  const missingPagoFields = useMemo(() => {
    const missing: string[] = [];
    const montoNumber = Number(String(montoTotal || "").replace(/,/g, ""));

    if (!selectedClientId) missing.push("Cliente");
    if (!selectedCompanyId) missing.push("Empresa");
    if (!selectedOperationTypeKey) missing.push("Tipo");
    if (!Number.isFinite(montoNumber) || montoNumber <= 0) missing.push("Monto");
    if (!fechaPago) missing.push("Fecha");
    if (!moneda) missing.push("Moneda");
    if (!comprobantePagoFile) missing.push("Comprobante");

    return missing;
  }, [selectedClientId, selectedCompanyId, selectedOperationTypeKey, montoTotal, fechaPago, moneda, comprobantePagoFile]);

  const isPagoFormComplete = missingPagoFields.length === 0;
  const pagoFormTooltip = isPagoFormComplete ? "" : `Campos incompletos: ${missingPagoFields.join(", ")}`;

  function resetNewPagoForm() {
    setSelectedClientId("");
    setSelectedCompanyId("");
    setSelectedOperationTypeKey("");
    setMontoTotal("");
    setFechaPago(getTodayDateInputValue());
    setPaymentTime("12:00:00");
    setMoneda("MXN");
    setPaymentForm("03");
    setNotaInicial("");
    setReceiptLearningSignals({});
    setComprobantePagoFile(null);
    setComprobantePagoDragActive(false);
    setPageMsg("");
  }

  function openNewPagoModal() {
    setIsPagoPageDragging(false);
    resetNewPagoForm();
    setOpenNewPago(true);
  }

  // MAT opens the existing authorized payment form directly after route access resolves.
  useEffect(() => {
    if (!canCreatePagos) return;
    if (matCreateOnly) {
      if (!matFormHasOpenedRef.current) openNewPagoModal();
      return;
    }
    if (new URLSearchParams(window.location.search).get("nuevo") !== "1") return;
    matEmbedRef.current = new URLSearchParams(window.location.search).get("matEmbed") === "1";
    openNewPagoModal();
    window.history.replaceState(null, "", window.location.pathname);
  }, [canCreatePagos, matCreateOnly]);

  const RECEIPT_MATCH_LOW_VALUE_WORDS = new Set([
    "sa",
    "cv",
    "de",
    "del",
    "la",
    "el",
    "los",
    "las",
    "y",
    "sapi",
    "sofom",
    "enr",
    "rl",
    "sc",
    "ac",
    "comercializadora",
    "comercial",
    "distribuidora",
    "distribuciones",
    "servicios",
    "productos",
    "soluciones",
    "empresa",
    "corporativo",
    "grupo",
    "constructora",
    "operadora",
    "operaciones",
    "sistemas",
    "sistema",
    "redes",
    "equipamiento",
    "telecom",
    "telecomunicaciones",
    "tecnologia",
    "tecnologias",
    "integral",
    "integrales",
    "mexico",
    "mexicana",
    "mexicano",
  ]);

  function normalizeReceiptMatchText(value: unknown) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function receiptMatchTokens(value: unknown) {
    return normalizeReceiptMatchText(value)
      .split(" ")
      .map((token) => token.trim())
      .filter(
        (token) =>
          token.length >= 2 &&
          !RECEIPT_MATCH_LOW_VALUE_WORDS.has(token),
      );
  }

  function receiptBigrams(value: string) {
    const compact = value.replace(/\s+/g, "");
    const set = new Set<string>();

    if (compact.length <= 1) {
      if (compact) set.add(compact);
      return set;
    }

    for (let i = 0; i < compact.length - 1; i += 1) {
      set.add(compact.slice(i, i + 2));
    }

    return set;
  }

  function receiptDiceSimilarity(left: string, right: string) {
    const a = receiptBigrams(left);
    const b = receiptBigrams(right);

    if (a.size === 0 || b.size === 0) return 0;

    let common = 0;
    a.forEach((part) => {
      if (b.has(part)) common += 1;
    });

    return (2 * common) / (a.size + b.size);
  }

  function receiptNameSimilarity(detectedName: string, candidateName: string) {
    const wanted = normalizeReceiptMatchText(detectedName);
    const candidate = normalizeReceiptMatchText(candidateName);

    if (!wanted || !candidate) return 0;
    if (wanted === candidate) return 1;

    const wantedTokens = receiptMatchTokens(wanted);
    const candidateTokens = receiptMatchTokens(candidate);

    const wantedCore = wantedTokens.join(" ");
    const candidateCore = candidateTokens.join(" ");

    if (wantedCore && candidateCore && wantedCore === candidateCore) {
      return 0.99;
    }

    if (
      wantedCore.length >= 4 &&
      candidateCore.length >= 4 &&
      (wantedCore.includes(candidateCore) ||
        candidateCore.includes(wantedCore))
    ) {
      const shorter = Math.min(wantedCore.length, candidateCore.length);
      const longer = Math.max(wantedCore.length, candidateCore.length);
      return Math.min(0.985, 0.94 + 0.045 * (shorter / longer));
    }

    const wantedSet = new Set(wantedTokens);
    const candidateSet = new Set(candidateTokens);

    const commonDistinctive = wantedTokens.filter(
      (token) =>
        token.length >= 5 &&
        candidateSet.has(token),
    );

    if (commonDistinctive.length > 0) {
      const longest = Math.max(...commonDistinctive.map((token) => token.length));
      const bonus = Math.min(0.035, Math.max(0, longest - 5) * 0.005);

      // Una palabra distintiva exacta es una seÃ±al fuerte:
      // NORREY, AIMIERA, SETUBAL, INSERVICE, etc.
      return Math.min(0.985, 0.94 + bonus);
    }

    const union = new Set([...wantedTokens, ...candidateTokens]);

    let common = 0;
    wantedSet.forEach((token) => {
      if (candidateSet.has(token)) common += 1;
    });

    const jaccard = union.size > 0 ? common / union.size : 0;
    const coverage =
      Math.min(wantedSet.size, candidateSet.size) > 0
        ? common / Math.min(wantedSet.size, candidateSet.size)
        : 0;
    const dice = receiptDiceSimilarity(
      wantedCore || wanted,
      candidateCore || candidate,
    );

    return Math.max(
      jaccard * 0.7 + coverage * 0.3,
      dice * 0.9,
    );
  }

  function normalizeReceiptRfc(value: unknown) {
    return String(value || "")
      .toUpperCase()
      .replace(/[^A-Z0-9&Ã‘]/g, "")
      .trim();
  }

  function normalizeReceiptDigits(value: unknown) {
    return String(value || "").replace(/\D/g, "");
  }

  function receiptItemNames(item: any) {
    return [
      item?.name,
      item?.nombre,
      item?.label,
      item?.razonSocial,
      item?.businessName,
      item?.commercialName,
      item?.nombreComercial,
      item?.empresaNombre,
      item?.clienteNombre,
      item?.companyName,
      item?.clientName,
      item?.displayName,
      item?.legalName,
      item?.shortName,
      item?.alias,
      item?.depositAlias,
    ]
      .map((value) => String(value || "").trim())
      .filter(Boolean);
  }

  function receiptItemRfcs(item: any) {
    return [
      item?.rfc,
      item?.RFC,
      item?.taxId,
      item?.taxID,
    ]
      .map(normalizeReceiptRfc)
      .filter(Boolean);
  }

  function receiptItemAccounts(item: any) {
    const depositClabes = Array.isArray(item?.depositClabes)
      ? item.depositClabes
      : [];

    return [
      item?.clabe,
      item?.CLABE,
      item?.bankClabe,
      item?.cuenta,
      item?.account,
      item?.accountNumber,
      ...depositClabes,
    ]
      .map(normalizeReceiptDigits)
      .filter((value) => value.length >= 4);
  }

  function scoreReceiptCatalogItem(
    item: any,
    detectedName: string,
    detectedRfc = "",
    detectedClabe = "",
    detectedAccount = "",
  ) {
    const nameScore = Math.max(
      0,
      ...receiptItemNames(item).map((name) =>
        receiptNameSimilarity(detectedName, name),
      ),
    );

    let score = nameScore;

    const wantedRfc = normalizeReceiptRfc(detectedRfc);
    if (
      wantedRfc &&
      receiptItemRfcs(item).some((rfc) => rfc === wantedRfc)
    ) {
      score = Math.max(score, 0.995);
    }

    const wantedClabe = normalizeReceiptDigits(detectedClabe);
    if (
      wantedClabe.length === 18 &&
      receiptItemAccounts(item).some(
        (account) => account === wantedClabe,
      )
    ) {
      score = Math.max(score, 1);
    }

    const wantedAccount = normalizeReceiptDigits(detectedAccount);
    if (wantedAccount.length >= 4) {
      const accountMatch = receiptItemAccounts(item).some((account) => {
        const minLength = Math.min(account.length, wantedAccount.length);
        const suffixLength = Math.min(8, minLength);
        if (suffixLength < 4) return false;
        return (
          account.slice(-suffixLength) ===
          wantedAccount.slice(-suffixLength)
        );
      });

      if (accountMatch) {
        score = Math.max(score, 0.97);
      }
    }

    return score;
  }

  function findUniqueReceiptCatalogMatch(
    items: any[],
    detectedName: string,
    signals?: {
      rfc?: string;
      clabe?: string;
      account?: string;
    },
  ) {
    const name = String(detectedName || "").trim();
    const rfc = String(signals?.rfc || "").trim();
    const clabe = String(signals?.clabe || "").trim();
    const account = String(signals?.account || "").trim();

    if (!name && !rfc && !clabe && !account) return null;

    const exactClabe = normalizeReceiptDigits(clabe);

    if (exactClabe.length === 18) {
      const exactMatches = items.filter((item) =>
        receiptItemAccounts(item).some(
          (candidate) => candidate === exactClabe,
        ),
      );

      if (exactMatches.length === 1) {
        return {
          item: exactMatches[0],
          score: 1,
          secondScore: 0,
        };
      }

      if (exactMatches.length > 1) {
        return null;
      }
    }

    // Si el comprobante solo muestra una terminacion de la cuenta/CLABE,
    // permitir match deterministico siempre que sea unica en el catalogo.
    if (exactClabe.length >= 4 && exactClabe.length < 18) {
      const suffixLengths = [8, 6, 4].filter(
        (length) => exactClabe.length >= length,
      );

      for (const suffixLength of suffixLengths) {
        const suffix = exactClabe.slice(-suffixLength);

        const suffixMatches = items.filter((item) =>
          receiptItemAccounts(item).some((candidate) =>
            candidate.endsWith(suffix),
          ),
        );

        if (suffixMatches.length === 1) {
          return {
            item: suffixMatches[0],
            score: 1,
            secondScore: 0,
          };
        }

        if (suffixMatches.length > 1) {
          return null;
        }
      }
    }

    const ranked = items
      .map((item) => ({
        item,
        score: scoreReceiptCatalogItem(
          item,
          name,
          rfc,
          clabe,
          account,
        ),
      }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score);

    const best = ranked[0];
    const second = ranked[1];

    if (!best) return null;

    const minimumScore =
      rfc || clabe || account
        ? 0.78
        : 0.7;

    if (best.score < minimumScore) {
      return null;
    }

    const margin = second
      ? best.score - second.score
      : 1;

    const strongDistinctiveWinner = best.score >= 0.94;

    if (
      second &&
      !strongDistinctiveWinner &&
      margin < 0.1
    ) {
      return null;
    }

    if (
      second &&
      strongDistinctiveWinner &&
      second.score >= 0.94 &&
      margin < 0.04
    ) {
      return null;
    }

    return {
      item: best.item,
      score: best.score,
      secondScore: second?.score || 0,
    };
  }
  function isPagoQuickPdf(file: File) {
    const name = String(file?.name || "").toLowerCase();
    const type = String(file?.type || "").toLowerCase();

    return (
      type === "application/pdf" ||
      type === "image/jpeg" ||
      type === "image/png" ||
      type === "image/webp" ||
      /\.(pdf|jpg|jpeg|png|webp)$/.test(name)
    );
  }

  function receiptBatchKey(file: File, index: number) {
    return `${file.name}__${file.size}__${file.lastModified}__${index}`;
  }

  async function analyzeReceiptBatch(files: File[]) {
    const batchContext = { ...receiptContextRef.current };
    if (!receiptItemIsCurrent({ receiptContext: batchContext })) return;
    const valid = files.filter(isPagoQuickPdf);
    const rejectedTypeCount = files.length - valid.length;
    const oversized = valid.filter((file) => file.size > 1 * 1024 * 1024);
    const accepted = valid.filter((file) => file.size <= 1 * 1024 * 1024);

    if (accepted.length === 0) {
      setPageMsg(
        oversized.length > 0
          ? "Los comprobantes PDF exceden el limite de 1 MB."
          : "No se encontraron comprobantes PDF validos.",
      );
      return;
    }

    const initialItems: Array<{ key: string; file: File; status: string; parsed: any; operationTypeKey: string; error: string; selectedClientId?: string; selectedCompanyId?: string; receiptContext: ReceiptActorContext }> = accepted.map((file, index) => ({
      key: receiptBatchKey(file, index),
      file,
      status: "PENDING",
      parsed: null,
      operationTypeKey: receiptDefaultKey || "",
      receiptContext: { ...receiptContextRef.current },
      error: "",
    }));

    setIsPagoPageDragging(false);
    setReceiptBatchItems(initialItems);
    setReceiptBatchOpen(true);
    setReceiptBatchBusy(true);
    setPageMsg(
      rejectedTypeCount > 0 || oversized.length > 0
        ? `Analizando ${accepted.length} comprobante(s). Se omitieron ${rejectedTypeCount + oversized.length} archivo(s) no compatibles.`
        : `Analizando ${accepted.length} comprobante(s)...`,
    );

    const queue = [...initialItems];
    let cursor = 0;

    async function worker() {
      while (true) {
        const currentIndex = cursor;
        cursor += 1;
        if (currentIndex >= queue.length) return;

        const item = queue[currentIndex];
        if (!receiptItemIsCurrent(item)) return;

        setReceiptBatchItems((current) =>
          receiptItemIsCurrent(item) ? (current.map((row) =>
            row.key === item.key
              ? { ...row, status: "ANALYZING" }
              : row,
          )) : current,
        );

        try {
          const requestedOperationTypeKey = item.operationTypeKey;
          const parsed = await parsePagoReceiptPdfFile(item.file, { assertContext: () => assertReceiptItemCurrent(item), operationTypeKey: requestedOperationTypeKey, selectedClientId: item.selectedClientId, selectedCompanyId: item.selectedCompanyId });
          assertReceiptItemCurrent(item);
          const operationTypeKey = receiptResolvedOperationTypeKey(requestedOperationTypeKey, parsed.identification);

          const analyzed = { ...item, parsed, operationTypeKey,
            status: parsed.identification?.status === "REGISTERED" ? "DUPLICATE" : "READY",
            error: parsed.identification?.status === "REGISTERED" ? "El comprobante ya corresponde a un pago registrado." : "" };
          setReceiptBatchItems(current => receiptItemIsCurrent(item) ? (current.map(row => row.key === item.key ? analyzed : row)) : current);
          if (receiptCanResumeRegisteredUpload(parsed.identification) || automaticReceiptPayload(parsed.identification, operationTypeKey)) await registerReceiptItem(analyzed);

        } catch (error: any) {
          if (!receiptItemIsCurrent(item)) return;
          setReceiptBatchItems((current) =>
            receiptItemIsCurrent(item) ? (current.map((row) =>
              row.key === item.key
                ? {
                    ...row,
                    status: "ERROR",
                    error:
                      error?.message ||
                      "No se pudo analizar este comprobante.",
                  }
                : row,
            )) : current,
          );
        }
      }
    }

    await Promise.all([worker(), worker(), worker()]);
    if (!receiptItemIsCurrent({ receiptContext: batchContext })) return;
    setReceiptBatchBusy(false);
    setPageMsg("Lote analizado. Revisa los datos y confirma los pagos que deseas registrar.");
  }

  function getReceiptBatchMissingFields(item: any): string[] {
    const parsed = item?.parsed || {};
    const missing = automaticReceiptMissing(parsed.identification, String(item.operationTypeKey || ""));

    if (!item?.file) missing.push("comprobante");
    if (!item?.operationTypeKey) missing.push("tipo de operacion");

    const amount = Number(parsed.amount || 0);
    if (!Number.isFinite(amount) || amount <= 0) {
      missing.push("monto");
    }

    return missing;
  }

  async function revalidateReceiptItem(item: any, registerAfterValidation = false) {
    if (!receiptItemIsCurrent(item)) return;
    if (receiptBatchBusy || receiptBatchCreating || !item.file) return;
    setReceiptBatchBusy(true);
    setReceiptBatchItems(rows => receiptItemIsCurrent(item) ? (rows.map(row => row.key === item.key ? { ...row, status: "ANALYZING", error: "" } : row)) : rows);
    try {
      const selections = receiptIdentitySelections(item, item.parsed?.identification, registerAfterValidation);
      const parsed = await parsePagoReceiptPdfFile(item.file, { assertContext: () => assertReceiptItemCurrent(item), operationTypeKey: String(item.operationTypeKey || ""), ...selections });
      const operationTypeKey = receiptResolvedOperationTypeKey(String(item.operationTypeKey || ""), parsed.identification);
      const analyzed = { ...item, ...selections, parsed, operationTypeKey, status: parsed.identification?.status === "REGISTERED" ? "DUPLICATE" : "READY",
        error: parsed.identification?.status === "REGISTERED" ? "El comprobante ya corresponde a un pago registrado." : "" };
      assertReceiptItemCurrent(item);
      setReceiptBatchItems(rows => receiptItemIsCurrent(item) ? (rows.map(row => row.key === item.key ? analyzed : row)) : rows);
      if (registerAfterValidation && (automaticReceiptPayload(parsed.identification, operationTypeKey) || receiptCanResumeRegisteredUpload(parsed.identification))) await registerReceiptItem(analyzed);
    } catch (error: any) {
      if (!receiptItemIsCurrent(item)) return;
      assertReceiptItemCurrent(item);
      setReceiptBatchItems(rows => receiptItemIsCurrent(item) ? (rows.map(row => row.key === item.key ? { ...row, status: "ERROR", error: error?.message || "No se pudo validar." } : row)) : rows);
    } finally { if (receiptItemIsCurrent(item)) setReceiptBatchBusy(false); }
  }

  async function correctReceiptField(item: any, field: ReceiptCorrectionField, value: string, correctedField: ReceiptCorrectionField = field) {
    if (!receiptItemIsCurrent(item)) return;
    const parsed = item.parsed;
    if (!parsed?.analysisId || receiptBatchBusy || receiptBatchCreating) throw new Error("Espera a que termine la operación actual.");
    setReceiptBatchBusy(true);
    try {
      const result = await correctPagoReceiptSemanticField({ assertContext: () => assertReceiptItemCurrent(item), analysisId: parsed.analysisId, field, correctedField, correctedValue: value,
        expectedCorrectionVersion: parsed.correctionVersion, operationTypeKey: String(item.operationTypeKey || ""),
        selectedClientId: item.selectedClientId, selectedCompanyId: item.selectedCompanyId });
      if (!result.receipt || !result.semanticReceipt || !result.identification) throw new Error("La corrección requiere una nueva validación del servidor.");
      assertReceiptItemCurrent(item);
      setReceiptBatchItems(rows => receiptItemIsCurrent(item) ? (rows.map(row => row.key === item.key ? { ...row,
        operationTypeKey: receiptResolvedOperationTypeKey(item.operationTypeKey, result.identification),
        parsed: { ...parsed, ...result.receipt, semanticReceipt: result.semanticReceipt, identification: result.identification, correctionVersion: result.correctionVersion },
        status: result.identification.status === "REGISTERED" ? "DUPLICATE" : "READY", error: "" } : row)) : rows);
    } finally { if (receiptItemIsCurrent(item)) setReceiptBatchBusy(false); }
  }

  async function confirmReceiptItem(item: any) {
    if (!receiptItemIsCurrent(item)) return;
    if (receiptBatchBusy || receiptBatchCreating || !canCreatePagos || item.editingReceipt || item.status === "CREATED") return;
    setReceiptBatchCreating(true);
    try { await registerReceiptItem(item); } finally { if (receiptItemIsCurrent(item)) setReceiptBatchCreating(false); }
  }

  const receiptBatchCreationSummary = useMemo(() => {
    const readyToCreate = receiptBatchItems.filter(
      (row) =>
        row?.status === "READY" &&
        !row?.createdPagoId && !row?.editingReceipt &&
        getReceiptBatchMissingFields(row).length === 0,
    );

    const needsReview = receiptBatchItems.filter(
      (row) =>
        row?.status === "READY" &&
        getReceiptBatchMissingFields(row).length > 0,
    );

    return {
      readyToCreate,
      needsReview,
    };
  }, [receiptBatchItems]);

  // The batch closes by itself once every receipt has its pago created and its
  // file uploaded; any error or pending review keeps it open.
  useEffect(() => {
    if (!receiptBatchOpen || receiptBatchBusy || receiptBatchCreating || !receiptBatchItems.length) return;
    if (!receiptBatchItems.every(row => row?.status === "CREATED")) return;
    setReceiptBatchOpen(false);
    setReceiptBatchItems([]);
  }, [receiptBatchOpen, receiptBatchBusy, receiptBatchCreating, receiptBatchItems]);

  function getReceiptBatchStatusLabel(item: any): string {
    switch (String(item?.status || "")) {
      case "PENDING":
        return "Pendiente";
      case "ANALYZING":
        return "Analizando";
      case "READY":
        return getReceiptBatchMissingFields(item).length === 0
          ? "Listo para crear"
          : "Requiere revision";
      case "CREATING":
        return "Creando pago";
      case "UPLOADING":
        return "Subiendo comprobante";
      case "CREATED":
        return "Pago creado";
      case "CREATE_ERROR":
        return "Error al crear pago";
      case "DUPLICATE":
        return "Comprobante ya registrado";
      case "UPLOAD_ERROR":
        return "Pago creado / error en comprobante";
      case "ERROR":
        return "Error de analisis";
      default:
        return "Pendiente";
    }
  }

  async function registerReceiptItem(item: any) {
    if (!receiptItemIsCurrent(item)) return false;
    const update = (patch: Record<string, unknown>) => setReceiptBatchItems(rows => receiptItemIsCurrent(item) ? rows.map(row => row.key === item.key ? { ...row, ...patch } : row) : rows);
    let createdPagoId = "";
    const uploadExisting = async (pagoId: string) => {
      assertReceiptItemCurrent(item);
      createdPagoId = pagoId;
      update({ status: "UPLOADING", createdPagoId: pagoId, error: "" });
      await uploadPagoDoc({ assertContext: () => assertReceiptItemCurrent(item), pagoId, documentType: "COMPROBANTE_PAGO", customDocumentTypeLabel: "", file: item.file, onProgress: () => undefined });
      assertReceiptItemCurrent(item);
      return pagoId;
    };
    try {
      update({ status: "CREATING", error: "" });
      const identification = item.parsed?.identification;
      const payload = automaticReceiptPayload(identification, String(item.operationTypeKey || ""));
      let pagoId: string;
      if (receiptCanResumeRegisteredUpload(identification)) {
        pagoId = await uploadExisting(identification.pagoId);
      } else {
        if (!payload) throw new Error("El comprobante requiere revisión antes del registro.");
        try {
          pagoId = await createPagoWithReceipt({ ...payload, assertContext: () => assertReceiptItemCurrent(item), file: item.file, onDuplicateWarning: message => update({ duplicateWarning: message }), onPagoCreated: id => {
            createdPagoId = id; update({ status: "UPLOADING", createdPagoId: id });
          } });
        } catch (error: any) {
          if (!receiptItemIsCurrent(item)) return false;
          const code = String(error?.details?.code || error?.code || "").toUpperCase();
          if (createdPagoId || (!code.includes("ALREADY-EXISTS") && !code.includes("PAGO_RECEIPT_DUPLICATE"))) throw error;
          // A concurrent worker may have created this exact payment. Re-parse to obtain server-authorized recovery.
          const parsed = await parsePagoReceiptPdfFile(item.file, { assertContext: () => assertReceiptItemCurrent(item), operationTypeKey: String(item.operationTypeKey || ""), selectedClientId: item.selectedClientId, selectedCompanyId: item.selectedCompanyId });
          update({ parsed, operationTypeKey: receiptResolvedOperationTypeKey(item.operationTypeKey, parsed.identification) });
          if (!receiptCanResumeRegisteredUpload(parsed.identification)) throw error;
          pagoId = await uploadExisting(parsed.identification.pagoId);
        }
      }
      assertReceiptItemCurrent(item);
      update({ status: "CREATED", createdPagoId: pagoId, error: "" });
      return true;
    } catch (error: any) {
      if (!receiptItemIsCurrent(item)) return false;
      const code = String(error?.details?.code || error?.code || "").toUpperCase();
      update({ status: createdPagoId ? "UPLOAD_ERROR" : code.includes("ALREADY-EXISTS") || code.includes("PAGO_RECEIPT_DUPLICATE") ? "DUPLICATE" : "CREATE_ERROR",
        ...(createdPagoId ? { createdPagoId } : {}), error: error?.message || "No se pudo registrar el comprobante." });
      return false;
    }
  }

  async function createReadyReceiptBatch() {
    if (!canCreatePagos || receiptBatchBusy || receiptBatchCreating) return;
    const rows = receiptBatchCreationSummary.readyToCreate;
    if (!rows.length || !receiptItemIsCurrent(rows[0])) return;
    setReceiptBatchCreating(true);
    try { for (const item of rows) { if (!receiptItemIsCurrent(item)) return; await registerReceiptItem(item); } }
    finally { if (receiptItemIsCurrent(rows[0])) setReceiptBatchCreating(false); }
  }

  function closeNewPagoModal() {
    if (saving) return;
    resetNewPagoForm();
    setOpenNewPago(false);
  }

  useEffect(() => {
    function hasFiles(event: DragEvent) {
      return Array.from(event.dataTransfer?.types || []).includes("Files");
    }

    function isPagoPdf(file: File) {
      const name = String(file.name || "").toLowerCase();
      const type = String(file.type || "").toLowerCase();

      return (
        type === "application/pdf" ||
        type === "image/jpeg" ||
        type === "image/png" ||
        type === "image/webp" ||
        /\.(pdf|jpg|jpeg|png|webp)$/.test(name)
      );
    }

    function handlePagoWindowDragOver(event: DragEvent) {
      if (!hasFiles(event)) return;
      if (!canCreatePagos || openNewPago || saving) return;

      event.preventDefault();
      setIsPagoPageDragging(true);
    }

    function handlePagoWindowDragLeave(event: DragEvent) {
      if (
        event.clientX <= 0 ||
        event.clientY <= 0 ||
        event.clientX >= window.innerWidth ||
        event.clientY >= window.innerHeight
      ) {
        setIsPagoPageDragging(false);
      }
    }

    function handlePagoWindowDrop(event: DragEvent) {
      if (!hasFiles(event)) return;
      if (!canCreatePagos || openNewPago || saving) return;

      event.preventDefault();
      setIsPagoPageDragging(false);

      const files = Array.from(event.dataTransfer?.files || []);
      void analyzeReceiptBatch(files);
    }

    window.addEventListener("dragover", handlePagoWindowDragOver, true);
    window.addEventListener("dragleave", handlePagoWindowDragLeave, true);
    window.addEventListener("drop", handlePagoWindowDrop, true);

    return () => {
      window.removeEventListener("dragover", handlePagoWindowDragOver, true);
      window.removeEventListener("dragleave", handlePagoWindowDragLeave, true);
      window.removeEventListener("drop", handlePagoWindowDrop, true);
    };
  }, [canCreatePagos, openNewPago, saving]);
  useEffect(() => {
    if (!openNewPago) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeNewPagoModal();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openNewPago, saving]);

  const range = useMemo(() => getScopeRange(mode, baseDate, customRange), [mode, baseDate, customRange]);

  const [discovery, setDiscovery] = useState<OperationDiscoverySeed | null>(null);
  const operationScopeKey = `${myUid}:${rootId}:${role}:${range.from.getTime()}:${range.to.getTime()}:${creatorUid}`;

  useLiveOperationRows({
    collectionName: "pagos", rows: pagos, setRows: setPagos,
    enabled: Boolean(myUid && rootId && canViewPagos),
    discovery, scope: { uid: myUid || "", rootId: rootId || "", role, fromMillis: range.from.getTime(), toMillis: range.to.getTime(), creatorUid: isSuperAdmin(role) || isAdmin(role) ? creatorUid : undefined },
    scopeKey: operationScopeKey,
    onError: setPageMsg,
  });

  useEffect(() => {
    const current = (row: any) => row ? pagos.find((item) => item.id === row.id) || null : null;
    setNotesFor(current);
    setApplyFor(current);
    setViewAplicacionesFor(current);
    setPagoDocsFor(current);
  }, [pagos]);

  useEffect(() => {
    clientesRef.current = clientes;
  }, [clientes]);

  useEffect(() => {
    const q = String(searchParams.get("q") || "").trim();
    if (q) {
      setFilter(q);
    }
  }, [searchParams]);

  const loadPagosPage = useCallback(async (append = false) => {
    if (!canViewPagos || !rootId || !myUid) {
      setPagos([]);
      setLoadingPagos(false);
      return;
    }
    append ? setLoadingMorePagos(true) : setLoadingPagos(true);
    const requestSeq = ++pagosRequestSeq.current;
    try {
      const page = await listPagos(append && pagoCursor ? {
        creatorUid: isSuperAdmin(role) || isAdmin(role) ? creatorUid : undefined,
        limit: 100,
        fromMillis: range.from.getTime(),
        toMillis: range.to.getTime(),
        cursorSeconds: pagoCursor.seconds,
        cursorNanoseconds: pagoCursor.nanoseconds,
        cursorId: pagoCursor.id,
      } : { limit: 100, fromMillis: range.from.getTime(), toMillis: range.to.getTime(), creatorUid: isSuperAdmin(role) || isAdmin(role) ? creatorUid : undefined });
      if (requestSeq !== pagosRequestSeq.current) return;
      setPagos((current) => append ? [...current, ...page.items.filter((item) => !current.some((row) => row.id === item.id))] : page.items);
      if (!append) setDiscovery(operationDiscoverySeed(operationScopeKey, page.items));
      setCreatorOptions(page.creatorOptions || []);
      setPagoCursor(page.nextCursor);
      setHasMorePagos(page.hasMore);
    } catch (error: any) {
      if (requestSeq !== pagosRequestSeq.current) return;
      setPageMsg(`No se pudieron cargar pagos: ${String(error?.message || "Error interno.")}`);
    } finally {
      if (requestSeq === pagosRequestSeq.current) { setLoadingPagos(false); setLoadingMorePagos(false); }
    }
  }, [canViewPagos, rootId, myUid, pagoCursor, range, creatorUid, role, operationScopeKey]);

  useEffect(() => { setPagoCursor(null); setHasMorePagos(false); setPagos([]); void loadPagosPage(false); return () => { pagosRequestSeq.current++; }; }, [canViewPagos, rootId, myUid, range, creatorUid, role]);

  useEffect(() => {
    if (!canViewPagos || !rootId || !myUid) {
      setClientes([]);
      return;
    }

    return listScopedClients(
      { uid: myUid, role, rootId },
      (items) => setClientes(items as any[]),
      () => setClientes([])
    );
  }, [canViewPagos, rootId, myUid, role]);

  useEffect(() => {
    if (!canViewPagos || !myUid || !role) {
      setCompanies([]);
      return;
    }

    return listCompanies(
      { uid: myUid, role: role as any },
      (items) => setCompanies(items as any[]),
      () => setCompanies([])
    );
  }, [canViewPagos, myUid, role]);

  useEffect(() => {
    if (!canViewPagos || !rootId || !myUid) {
      setSolicitudes([]);
      return;
    }

    let qy: Query<DocumentData>;
    if (isSuperAdmin(role)) {
      qy = query(collection(db, "solicitudes"), where("rootId", "==", rootId));
    } else if (isAdmin(role)) {
      qy = query(collection(db, "solicitudes"), where("adminId", "==", myUid));
    } else if (isOperador(role)) {
      qy = query(collection(db, "solicitudes"), where("createdBy", "==", myUid));
    } else {
      setSolicitudes([]);
      return;
    }

    return onSnapshot(
      qy,
      (snap) => {
        setSolicitudes(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
      },
      (err) => {
        setPageMsg("No se pudieron cargar solicitudes.");
        setSolicitudes([]);
      }
    );
  }, [canViewPagos, rootId, myUid, role]);

  useEffect(() => {
    if (!notesFor?.id || !myUid || !rootId) return;
    void changePagoStatus({ pagoId: notesFor.id, hasUnreadMsg: false }).catch(() => {
      console.warn("No se pudo marcar la conversación como leída.");
    });
  }, [myUid, rootId, notesFor?.id]);

  useEffect(() => {
    if (!rootId || !myUid) {
      setPagoAplicaciones([]);
      return;
    }

    let qy: Query<DocumentData>;
    if (isSuperAdmin(role)) {
      qy = query(collection(db, "pagoAplicaciones"), where("rootId", "==", rootId));
    } else if (isAdmin(role)) {
      qy = query(collection(db, "pagoAplicaciones"), where("rootId", "==", rootId), where("adminId", "==", myUid));
    } else if (isOperador(role)) {
      qy = query(collection(db, "pagoAplicaciones"), where("rootId", "==", rootId), where("createdBy", "==", myUid));
    } else {
      setPagoAplicaciones([]);
      return;
    }

    return onSnapshot(
      qy,
      (snap) => {
        setPagoAplicaciones(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
      },
      (err) => {
        setPageMsg("No se pudieron cargar aplicaciones de pagos.");
        setPagoAplicaciones([]);
      }
    );
  }, [rootId, myUid, role]);

  useEffect(() => {
    if (!rootId || !viewAplicacionesFor?.id) {
      setApplicationComplementDocs([]);
      return;
    }
    const docsQuery = query(
      collection(db, "uploads"),
      where("rootId", "==", rootId),
      where("pagoId", "==", viewAplicacionesFor.id),
    );
    return onSnapshot(docsQuery, (snap) => {
      setApplicationComplementDocs(snap.docs.map((doc) => ({ id: doc.id, ...doc.data() })).filter((row: any) =>
        row.active === true && row.entityType === "pagos" && row.applicationId &&
        ["COMPLEMENTO_PAGO_XML", "COMPLEMENTO_PAGO_PDF"].includes(String(row.documentType || "").toUpperCase())));
    }, () => setApplicationComplementDocs([]));
  }, [rootId, viewAplicacionesFor?.id]);

  const downloadApplicationComplement = async (doc: any) => {
    if (!doc?.id || downloadingComplementId) return;
    setDownloadingComplementId(doc.id);
    try {
      const url = await getAuthorizedDocumentDownloadUrl(doc.id);
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (error: any) {
      setPageMsg(error?.message || "No fue posible descargar el complemento.");
    } finally {
      setDownloadingComplementId("");
    }
  };

  const clientesOrdenados = useMemo(() => {
    return [...clientes].sort((a, b) => clientLabel(a).localeCompare(clientLabel(b)));
  }, [clientes]);

  const selectedClient = useMemo(() => {
    return clientesOrdenados.find((c) => c.id === selectedClientId) || null;
  }, [clientesOrdenados, selectedClientId]);

  const companyOptions = useMemo(() => {
    return [...companies]
      .map((c: any) => {
        const value = String(c?.id || c?.companyId || "").trim();
        const label = String(
          c?.nombre ||
          c?.empresaNombre ||
          c?.razonSocial ||
          c?.name ||
          c?.alias ||
          value
        ).trim();

        const despachoId = String(c?.despachoId || "").trim();

        return { value, label, despachoId };
      })
      .filter((x) => x.value)
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [companies]);

  const selectedCompany = useMemo(() => {
    return companyOptions.find((c) => c.value === selectedCompanyId) || null;
  }, [companyOptions, selectedCompanyId]);


  useEffect(() => {
    if (!openNewPago) {
      setSelectedCompanyId("");
      setSelectedOperationTypeKey("");
    }
  }, [openNewPago]);

  useEffect(() => {
    if (!canViewPagos || !myUid) {
      setOperationTypes([]);
      setOperationTypesLoaded(false);
      return;
    }

    setOperationTypesLoaded(false);
    const qy = query(collection(db, "operationTypes"), orderBy("name"));

    return onSnapshot(
      qy,
      (snap) => {
        setOperationTypesLoaded(true);
        setOperationTypes(
          snap.docs
            .map((d) => ({ id: d.id, ...d.data() }))
            .filter(
              (x: any) =>
                x?.active !== false &&
                String(x?.category || "OPERACION").toUpperCase() ===
                  "OPERACION",
            ),
        );
      },
      (error) => {
        console.error("No se pudieron cargar operationTypes.", error);
        setOperationTypesLoaded(false);
        setOperationTypes([]);
      },
    );
  }, [canViewPagos, myUid]);

  const clientOptions = useMemo(() => {
    return clientesOrdenados.map((c) => ({
      value: c.id,
      label: clientLabel(c),
    }));
  }, [clientesOrdenados]);

  const currencyOptions = useMemo(() => {
    return [
      { value: "MXN", label: "MXN" },
      { value: "USD", label: "USD" },
      { value: "EUR", label: "EUR" },
    ];
  }, []);

  const solicitudesPendientesCliente = useMemo(() => {
    if (!selectedClient || !selectedCompanyId) return [];

    return solicitudes
      .filter((s) => !s?.oculto)
      .filter((s) => !isSolicitudTerminal(s))
      .filter((s) => matchSolicitudWithCliente(s, selectedClient.id, clientLabel(selectedClient)))
      .filter((s) => String(s?.companyId || "").trim() === String(selectedCompanyId || "").trim())
      .filter((s) => getSolicitudPendiente(s) > 0)
      .sort((a, b) => {
        const aSec = a?.createdAt?.seconds || 0;
        const bSec = b?.createdAt?.seconds || 0;
        return bSec - aSec;
      });
  }, [solicitudes, selectedClient]);

  const getFoliosPendientesByPago = (pago: any) => {
    return solicitudes
      .filter((s) => !s?.oculto)
      .filter((s) => !isSolicitudTerminal(s))
      .filter((s) => matchSolicitudWithCliente(s, pago?.clienteId, pago?.clienteNombre))
      .filter((s) => String(s?.companyId || "").trim() === String(pago?.companyId || "").trim())
      .filter((s) => getSolicitudPendiente(s) > 0)
      .sort((a, b) => {
        const aSec = a?.createdAt?.seconds || 0;
        const bSec = b?.createdAt?.seconds || 0;
        return bSec - aSec;
      });
  };

  // Solo usa datos ya cargados para explicar por que no aparece "Aplicar a folios".
  const hasPendientesEnOtraEmpresa = (pago: any) =>
    solicitudes.some(
      (s) =>
        !s?.oculto &&
        !isSolicitudTerminal(s) &&
        matchSolicitudWithCliente(s, pago?.clienteId, pago?.clienteNombre) &&
        String(s?.companyId || "").trim() !== String(pago?.companyId || "").trim() &&
        getSolicitudPendiente(s) > 0
    );

  const foliosAplicables = useMemo(() => {
    if (!applyFor) return [];

    const rows = getFoliosPendientesByPago(applyFor);

    if (!isPagoIqLinked(applyFor)) {
      return rows;
    }

    return rows.filter(
      (solicitud) =>
        /^\d{3,20}$/.test(
          getSolicitudIqFolioVisible(solicitud)
        )
    );
  }, [applyFor, solicitudes]);

  const aplicacionesDelPago = useMemo(() => {
    if (!viewAplicacionesFor?.id) return [];

    return pagoAplicaciones
      .filter((x) => String(x?.pagoId || "") === String(viewAplicacionesFor.id))
      .map((x) => {
        const solicitud = solicitudes.find((s) => String(s?.id || "") === String(x?.solicitudId || ""));
        return {
          ...x,
          folioSolicitud: solicitud?.folio || "Sin folio",
          solicitudStatus: solicitud?.status || "---",
          empresaNombre: solicitud?.empresaNombre || viewAplicacionesFor?.empresaNombre || "---",
          clienteNombre: solicitud?.clienteNombre || viewAplicacionesFor?.clienteNombre || "---",
        };
      })
      .sort((a, b) => (b?.createdAt?.seconds || 0) - (a?.createdAt?.seconds || 0));
  }, [viewAplicacionesFor, pagoAplicaciones, solicitudes]);

  const totalAplicarSeleccionado = useMemo(() => {
    return money2(
      foliosAplicables.reduce((acc, s) => {
        const monto = money2(applyAmounts[s.id] || 0);
        return acc + (monto > 0 ? monto : 0);
      }, 0)
    );
  }, [foliosAplicables, applyAmounts]);

  const pagosFiltradosOrdenados = useMemo(() => {
    const term = filter.trim().toLowerCase();

    const data = pagos
      .filter((p) => isTsWithinRange(p?.createdAt, range.from, range.to))
      .filter((p) => {
        const displayedFields = [
          getPagoFolio(p), getPagoIqFolio(p), getPagoIqStatus(p),
          p?.clienteNombre, p?.empresaNombre || p?.companyId,
          p?.montoTotal, toCurrency(p?.montoTotal), p?.status,
          p?.id, p?.clienteId,
        ];
        return displayedFields.some((value) => String(value ?? "").toLowerCase().includes(term));
      });

    return data.sort((a, b) => {
      let vA: any = a?.[sortConfig.key as keyof typeof a] ?? "";
      let vB: any = b?.[sortConfig.key as keyof typeof b] ?? "";

      if (sortConfig.key === "createdAt") {
        vA = a?.createdAt?.seconds || 0;
        vB = b?.createdAt?.seconds || 0;
      }

      if ((vA as any)?.seconds) vA = (vA as any).seconds;
      if ((vB as any)?.seconds) vB = (vB as any).seconds;

      if (vA < vB) return sortConfig.dir === "asc" ? -1 : 1;
      if (vA > vB) return sortConfig.dir === "asc" ? 1 : -1;
      return 0;
    });
  }, [pagos, filter, sortConfig, range]);

  const totales = useMemo(() => {
    return pagosFiltradosOrdenados.reduce(
      (acc, p) => {
        acc.total += Number(p?.montoTotal || 0);
        acc.aplicado += Number(p?.montoAplicado || 0);
        acc.disponible += Number(p?.montoDisponible || 0);
        return acc;
      },
      { total: 0, aplicado: 0, disponible: 0 }
    );
  }, [pagosFiltradosOrdenados]);

  function selectPagoReceiptFile(nextFile: File | null) {
    setReceiptLearningSignals({});
    if (!nextFile) {
      setComprobantePagoFile(null);
      return;
    }

    const name = String(nextFile.name || "").toLowerCase();
    const type = String(nextFile.type || "").toLowerCase();
    const allowed =
      type === "application/pdf" ||
      type.startsWith("image/") ||
      /\.(pdf|jpg|jpeg|png|webp)$/.test(name);

    if (!allowed) {
      setComprobantePagoFile(null);
      setPageMsg("El comprobante debe ser PDF, JPG, PNG o WEBP.");
      return;
    }

    if (nextFile.size > 1 * 1024 * 1024) {
      setComprobantePagoFile(null);
      setPageMsg("El comprobante excede el limite de 1 MB.");
      return;
    }

    setPageMsg("");
    setComprobantePagoFile(nextFile);
  }
  async function createPagoWithReceipt(input: {
    onDuplicateWarning?: (message: string) => void;
    clienteId: string;
    companyId: string;
    despachoId: string;
    empresaNombre: string;
    operationTypeKey: string;
    montoTotal: string | number;
    fechaPago: string;
    paymentTime?: string;
    paymentForm?: string;
    referencia?: string;
    concepto?: string;
    receiptIdentificationId?: string;
    moneda: string;
    notaInicial: string;
    detectedBankName?: string;
    detectedSenderName?: string;
    detectedBeneficiaryName?: string;
    detectedSourceAccount?: string;
    detectedDestinationAccount?: string;
    detectedPayerRfc?: string;
    detectedBeneficiaryRfc?: string;
    operatorSelectedBankName?: string;
    operatorSelectedAccount?: string;
    file: File;
    onPagoCreated?: (pagoId: string) => void;
    assertContext?: () => void;
  }) {
    const requestSeq = pagosRequestSeq.current;
    const createPayload = {
      clienteId: input.clienteId,
      companyId: input.companyId,
      despachoId: input.despachoId,
      empresaNombre: input.empresaNombre,
      operationTypeKey: input.operationTypeKey,
      montoTotal: input.montoTotal,
      fechaPago: input.fechaPago,
      paymentTime: input.paymentTime || "12:00:00",
      paymentForm: input.paymentForm || "",
      referencia: input.referencia || "",
      concepto: input.concepto || "",
      ...(input.receiptIdentificationId ? { receiptIdentificationId: input.receiptIdentificationId } : {}),
      moneda: input.moneda,
      notaInicial: input.notaInicial,
      detectedBankName: input.detectedBankName || "",
      detectedSenderName: input.detectedSenderName || "",
      detectedBeneficiaryName: input.detectedBeneficiaryName || "",
      detectedSourceAccount: input.detectedSourceAccount || "",
      detectedDestinationAccount: input.detectedDestinationAccount || "",
      detectedPayerRfc: input.detectedPayerRfc || "",
      detectedBeneficiaryRfc: input.detectedBeneficiaryRfc || "",
      operatorSelectedBankName: input.operatorSelectedBankName || "",
      operatorSelectedAccount: input.operatorSelectedAccount || "",
    };

    let createdPago: any;
    try {
      input.assertContext?.();
      createdPago = await createPago(createPayload);
      input.assertContext?.();
    } catch (error: any) {
      const details = error?.details || error?.customData?.details || {};
      if (input.receiptIdentificationId || String(details?.code || "") !== "PAGO_RECEIPT_RFC_MISMATCH") throw error;

      const mismatchLines = Array.isArray(details?.mismatches)
        ? details.mismatches.map((item: any) =>
            `${item?.message || "RFC distinto"} Detectado: ${item?.detected || "---"}. Esperado: ${item?.expected || "---"}.`,
          )
        : [];
      const accepted = window.confirm(
        [
          "El comprobante contiene RFC distintos a los registrados.",
          ...mismatchLines,
          "Si es un pago realizado por un tercero, puedes enviarlo de todos modos. La aceptacion quedara registrada para auditoria y aprendizaje de Hugo.",
          "¿Enviar de todos modos?",
        ].join("\n\n"),
      );
      if (!accepted) throw error;
      input.assertContext?.();
      createdPago = await createPago({ ...createPayload, acceptRfcMismatch: true });
      input.assertContext?.();
    }

    const createdPagoId = String(
      createdPago?.pagoId ||
      createdPago?.id ||
      createdPago?.data?.pagoId ||
      createdPago?.data?.id ||
      createdPago?.data?.data?.pagoId ||
      createdPago?.data?.data?.id ||
      createdPago?.result?.pagoId ||
      createdPago?.result?.id ||
      ""
    ).trim();

    if (!createdPagoId) {
      throw new Error(
        "Pago creado, pero no fue posible obtener el ID para subir el comprobante.",
      );
    }

    input.assertContext?.();
    input.onPagoCreated?.(createdPagoId);
    // A match on amount, date and reference without a clave de rastreo registers the pago but must be reviewed before acreditar.
    const duplicateWarning = String(createdPago?.duplicateWarning || createdPago?.data?.duplicateWarning || "").trim();
    if (duplicateWarning) {
      if (input.onDuplicateWarning) input.onDuplicateWarning(duplicateWarning);
      else setPageMsg(duplicateWarning);
    }

    // Publish only the new row; its document listener handles subsequent IQ writes.
    void getDoc(doc(db, "pagos", createdPagoId)).then((snapshot) => {
      input.assertContext?.();
      if (requestSeq !== pagosRequestSeq.current || !snapshot.exists()) return;
      const row = { ...snapshot.data(), id: snapshot.id };
      if (!operationBelongsToScope(row, "pagos", { uid: myUid || "", rootId: rootId || "", role, fromMillis: range.from.getTime(), toMillis: range.to.getTime(), creatorUid: isSuperAdmin(role) || isAdmin(role) ? creatorUid : undefined })) return;
      setPagos((current) => current.some((item) => item.id === row.id) ? current : [row, ...current]);
    }).catch(() => {
      try { input.assertContext?.(); } catch { return; }
      if (requestSeq === pagosRequestSeq.current) {
        setPageMsg("Pago creado; no se pudo mostrar la fila. Revisa tu conexión y permisos.");
      }
    });

    const uploadReceipt = () =>
      uploadPagoDoc({
        assertContext: input.assertContext,
        pagoId: createdPagoId,
        documentType: "COMPROBANTE_PAGO",
        customDocumentTypeLabel: "",
        file: input.file,
        onProgress: () => undefined,
      });

    try {
      await uploadReceipt();
    } catch (error: any) {
      error.pagoId = createdPagoId;
      throw error;
    }

    return createdPagoId;
  }

  const onCreatePago = async () => {
    const releaseTiming = beginOperationTiming();
    let createdId = "";
    if (!canCreatePagos) return;
    if (saving) return;

    const monto = Number(String(montoTotal).replace(/,/g, ""));    setPageMsg("");
    setPageMsg("");

    if (!isPagoFormComplete) {
      setPageMsg(`Completa: ${missingPagoFields.join(", ")}.`);
      return;
    }

    if (!selectedClientId) {
      setPageMsg("Selecciona un cliente.");
      return;
    }

    if (!selectedCompanyId) {
      setPageMsg("Selecciona la empresa a la que se esta depositando.");
      return;
    }
    if (!selectedOperationTypeKey) {
      setPageMsg("Selecciona el tipo de operacion.");
      return;
    }
    if (!selectedCompany?.despachoId) {
      setPageMsg("La empresa seleccionada no tiene despacho asignado. Corrige la empresa antes de crear el pago.");
      return;
    }
    if (!Number.isFinite(monto) || monto <= 0) {
      setPageMsg("Monto invalido.");
      return;
    }

    try {
      setSaving(true);

      await globalLoading.run(undefined, async () => {
        if (!comprobantePagoFile) {
          throw new Error("Selecciona el comprobante de pago.");
        }

        const selectedCompanyLearning = selectedCompany as any;

        await createPagoWithReceipt({
          clienteId: selectedClientId,
          companyId: selectedCompanyId,
          despachoId: selectedCompany?.despachoId || "",
          empresaNombre: selectedCompany?.label || "",
          operationTypeKey: selectedOperationTypeKey,
          montoTotal: parseMoneyInput(montoTotal),
          fechaPago: fechaPago || "",
          paymentTime,
          paymentForm,
          referencia: receiptLearningSignals.detectedReference || "",
          concepto: receiptLearningSignals.detectedConcept || "",
          moneda: moneda || "MXN",
          notaInicial: notaInicial.trim(),
          detectedBankName: receiptLearningSignals.detectedBankName || "",
          detectedSenderName: receiptLearningSignals.detectedSenderName || "",
          detectedBeneficiaryName: receiptLearningSignals.detectedBeneficiaryName || "",
          detectedSourceAccount: receiptLearningSignals.detectedSourceAccount || "",
          detectedDestinationAccount: receiptLearningSignals.detectedDestinationAccount || "",
          detectedPayerRfc: receiptLearningSignals.detectedPayerRfc || "",
          detectedBeneficiaryRfc: receiptLearningSignals.detectedBeneficiaryRfc || "",
          operatorSelectedBankName: String(selectedCompanyLearning?.bankName || selectedCompanyLearning?.banco || ""),
          operatorSelectedAccount: String(selectedCompanyLearning?.bankClabe || selectedCompanyLearning?.clabe || selectedCompanyLearning?.cuenta || ""),
          file: comprobantePagoFile,
          onPagoCreated: (id) => { createdId = id; },
        });

        setSelectedClientId("");
        setSelectedCompanyId("");
        setSelectedOperationTypeKey("");
        setMontoTotal("");
        setFechaPago("");
        setPaymentTime("12:00:00");
        setMoneda("MXN");
        setPaymentForm("03");
        setNotaInicial("");
        setReceiptLearningSignals({});
    setComprobantePagoFile(null);
        setOpenNewPago(false);
      });
      if (createdId) releaseTiming(createdId);
    } catch (e: any) {
      const createdPagoId = String(e?.pagoId || "").trim();
      setPageMsg(
        createdPagoId
          ? `El pago ya fue creado, pero el comprobante no termino de guardarse. No vuelvas a crear el pago; abre Docs en la fila y sube el comprobante nuevamente. ${e?.message || ""}`.trim()
          : e?.message || "No se pudo crear el pago.",
      );
    } finally {
      setSaving(false);
    }
  };

  const moveToConciliacion = async (pagoId: string) => {
    if (!canConciliatePagos) return;
    if (actionId) return;
    try {
      setActionId(pagoId);
      await globalLoading.run(undefined, async () => {
        await changePagoStatus({
          pagoId,
          newStatus: "CONCILIACION_PENDIENTE",
          conciliationNote: "Enviado a conciliacion desde modulo Pagos",
        });
      });
    } catch (e: any) {
      setPageMsg(e?.message || "No se pudo enviar a conciliacion.");
    } finally {
      setActionId("");
    }
  };

  const conciliarPago = async (pagoId: string) => {
    if (!canConciliatePagos) return;
    if (actionId) return;
    try {
      setActionId(pagoId);
      await globalLoading.run(undefined, async () => {
        await changePagoStatus({
          pagoId,
          newStatus: "CONCILIADO",
          conciliationNote: "Conciliado desde modulo Pagos",
        });
      });
    } catch (e: any) {
      setPageMsg(e?.message || "No se pudo conciliar el pago.");
    } finally {
      setActionId("");
    }
  };

  const requestRechazarPago = (pagoId: string) => {
    if (!canCancelPagos && !canConciliatePagos) return;
    if (actionId) return;

    setConfirmAction({
      title: "Rechazar pago",
      message: "Seguro que quieres rechazar este pago?",
      confirmLabel: "Rechazar",
      danger: true,
      onConfirm: () => rechazarPago(pagoId),
    });
  };
  const rechazarPago = async (pagoId: string) => {
    if (!canCancelPagos && !canConciliatePagos) return;
    if (actionId) return;

    try {
      setActionId(pagoId);
      await changePagoStatus({
        pagoId,
        newStatus: "RECHAZADO",
        conciliationNote: "Pago rechazado desde modulo Pagos",
      });
    } catch (e: any) {
      setPageMsg(e?.message || "No se pudo rechazar el pago.");
    } finally {
      setActionId("");
    }
  };

  const requestCancelarPago = (pagoId: string) => {
    if (!canCancelPagos) return;
    if (actionId) return;
    setConfirmAction({
      title: "Cancelar pago",
      message: "¿Seguro que quieres cancelar este pago? Esta accion cierra su seguimiento.",
      confirmLabel: "Cancelar pago",
      danger: true,
      onConfirm: async () => {
        setActionId(pagoId);
        try {
          await changePagoStatus({
            pagoId,
            newStatus: "CANCELADO",
            conciliationNote: "Pago cancelado desde modulo Pagos",
          });
        } catch (e: any) {
          setPageMsg(e?.message || "No se pudo cancelar el pago.");
        } finally {
          setActionId("");
        }
      },
    });
  };

  const applySelectedFolios = async () => {
    if (!canApplyPagos) return;
    if (!applyFor?.id) return;
    if (actionId || iqFlowActionRef.current) return;

    const seleccionados = foliosAplicables
      .map((solicitud) => {
        const monto = money2(applyAmounts[solicitud.id] || 0);
        return {
          solicitud,
          monto: Number.isFinite(monto) ? monto : 0,
          pendiente: getSolicitudPendiente(solicitud),
        };
      })
      .filter((item) => item.monto > 0);

    if (seleccionados.length === 0) {
      setPageMsg("Captura al menos un monto a aplicar.");
      return;
    }

    if (
      isPagoIqLinked(applyFor) &&
      seleccionados.some(
        (item) =>
          !/^\d{3,20}$/.test(
            getSolicitudIqFolioVisible(
              item.solicitud
            )
          )
      )
    ) {
      setPageMsg(
        "Una o mas solicitudes no tienen un folio IQ vinculado. No se puede preparar la Aplicacion de pagos IQ."
      );
      return;
    }

    const disponible = money2(applyFor?.montoDisponible || 0);
    const suma = money2(seleccionados.reduce((acc, item) => acc + item.monto, 0));

    if (suma > disponible) {
      setPageMsg("La suma excede el saldo disponible del pago.");
      return;
    }

    const excedido = seleccionados.find((item) => item.monto > item.pendiente);
    if (excedido) {
      setPageMsg(`El monto para ${excedido.solicitud?.folio || "la solicitud sin folio"} excede el pendiente.`);
      return;
    }

    const pago = applyFor;
    const idempotencyKey = applyRequestKeyRef.current || createPagoApplicationIdempotencyKey();
    const aplicaciones = seleccionados.map((item) => ({
      solicitudId: item.solicitud.id,
      montoAplicado: item.monto,
      solicitudFolio: item.solicitud?.folio || item.solicitud.id,
      invoiceType: item.solicitud?.tipoFactura || "",
      solicitudIqFolio:
        getSolicitudIqFolioVisible(
          item.solicitud
        ),
    }));

    applyRequestKeyRef.current = idempotencyKey;
    iqFlowActionRef.current = true;
    setIqHumanConfirmed(false);
    setIqFlowOpen(true);
    setIqFlow({
      pago,
      idempotencyKey,
      aplicaciones,
      applicationCount: aplicaciones.length,
      totalAmount: suma,
      stage: "PREPARING",
      message: "Aplicando el lote atomico en PAY0 y preparando la vista previa IQ.",
      pay0Result: null,
      planResult: null,
      executionResult: null,
    });
    setApplyFor(null);
    setApplyAmounts({});
    setActionId(pago.id);
    setIqFlowBusy(true);

    let pay0Result: any = null;
    try {
      pay0Result = await globalLoading.run(undefined, () => applyPagoToSolicitudesAtomic({
          pagoId: pago.id,
          idempotencyKey,
          aplicaciones: seleccionados.map((item) => ({
            solicitudId: item.solicitud.id,
            montoAplicado: item.monto,
          })),
        }));

        setIqFlowOpen(false);
        setIqFlow((current: any) => current ? {
          ...current,
          pay0Result,
          message: "Lote PAY0 confirmado. Prevalidando deposito y facturas en IQ.",
        } : current);

        const planResult = await preparePagoApplicationIqPlan({
          pagoId: pago.id,
          idempotencyKey,
          aplicaciones: aplicaciones.map((item) => ({
            solicitudId: item.solicitudId,
            montoAplicado: item.montoAplicado,
          })),
        });

        setIqFlow((current: any) => current ? {
          ...current,
          pay0Result,
          planResult,
          stage: getIqFlowStage(planResult),
          message: "Plan IQ prevalidado. Revisa cada dato antes de confirmar.",
        } : current);
      applyRequestKeyRef.current = "";
    } catch (error: any) {
      setIqFlow((current: any) => current ? {
        ...current,
        pay0Result,
        stage: "PREPARATION_ERROR",
        message: error?.message || "PAY0 fue procesado, pero no se pudo completar la prevalidacion IQ.",
      } : current);
    } finally {
      iqFlowActionRef.current = false;
      setIqFlowBusy(false);
      setActionId("");
    }
  };

  const retryIqPreparation = async () => {
    if (!iqFlow?.pago?.id || iqFlowActionRef.current) return;

    iqFlowActionRef.current = true;
    setIqFlowBusy(true);
    setIqHumanConfirmed(false);
    setIqFlow((current: any) => current ? {
      ...current,
      stage: "PREPARING",
      message: "Reintentando prevalidacion con la misma reserva idempotente.",
    } : current);

    try {
      let planResult: any;
      if (iqFlow.idempotencyKey && Array.isArray(iqFlow.aplicaciones) && iqFlow.aplicaciones.length > 0) {
        const aplicaciones = iqFlow.aplicaciones.map((item: any) => ({
          solicitudId: item.solicitudId,
          montoAplicado: item.montoAplicado,
        }));
        const pay0Result = await applyPagoToSolicitudesAtomic({
          pagoId: iqFlow.pago.id,
          idempotencyKey: iqFlow.idempotencyKey,
          aplicaciones,
        });
        planResult = await preparePagoApplicationIqPlan({
          pagoId: iqFlow.pago.id,
          idempotencyKey: iqFlow.idempotencyKey,
          aplicaciones,
        });
        setIqFlow((current: any) => current ? { ...current, pay0Result } : current);
      } else {
        planResult = await resumePagoApplicationIqPlan({ pagoId: iqFlow.pago.id });
      }

      setIqFlow((current: any) => current ? {
        ...current,
        planResult,
        stage: getIqFlowStage(planResult),
        message: "Plan IQ recuperado y listo para revision.",
      } : current);
    } catch (error: any) {
      setIqFlow((current: any) => current ? {
        ...current,
        stage: "PREPARATION_ERROR",
        message: error?.message || "No se pudo recuperar la prevalidacion IQ.",
      } : current);
    } finally {
      iqFlowActionRef.current = false;
      setIqFlowBusy(false);
    }
  };

  const refreshIqFlowStatus = async () => {
    if (!iqFlow?.pago?.id || iqFlowActionRef.current) return;

    iqFlowActionRef.current = true;
    setIqFlowBusy(true);
    try {
      const planResult = await resumePagoApplicationIqPlan({ pagoId: iqFlow.pago.id });
      setIqFlow((current: any) => current ? {
        ...current,
        planResult,
        stage: getIqFlowStage(planResult),
        message: planResult?.iqExecutionStatus === "IN_PROGRESS"
          ? "IQ continua procesando el lote. No se enviara un segundo intento."
          : "Estado IQ actualizado.",
      } : current);
    } catch (error: any) {
      setIqFlow((current: any) => current ? {
        ...current,
        stage: "CLIENT_UNKNOWN",
        message: error?.message || "No se pudo consultar el estado. No reintentes la ejecucion sin revisar.",
      } : current);
    } finally {
      iqFlowActionRef.current = false;
      setIqFlowBusy(false);
    }
  };

  const diagnoseIqMethods = async () => {
    if (!iqFlow?.planResult?.planId || !iqFlow?.planResult?.planHash) return;
    if (iqFlowActionRef.current) return;

    iqFlowActionRef.current = true;
    setIqFlowBusy(true);
    setIqFlow((current: any) => current ? {
      ...current,
      stage: "EXECUTING",
      message: "Probando 3 metodos IQ sin presionar Crear.",
    } : current);

    try {
      const diagnosticResult = await diagnosePagoApplicationIqMethods({
        planId: iqFlow.planResult.planId,
        planHash: iqFlow.planResult.planHash,
      });
      setIqFlow((current: any) => current ? {
        ...current,
        diagnosticResult,
        stage: "FAILED_SAFE",
        message: diagnosticResult?.message || "Diagnostico de 3 metodos finalizado sin ejecutar IQ.",
      } : current);
    } catch (error: any) {
      setIqFlow((current: any) => current ? {
        ...current,
        stage: "FAILED_SAFE",
        message: error?.message || "No se pudo completar el diagnostico de metodos. No se ejecuto IQ.",
      } : current);
    } finally {
      iqFlowActionRef.current = false;
      setIqFlowBusy(false);
    }
  };

  const executePreparedIqFlow = async () => {
    if (!iqHumanConfirmed || !iqFlow?.planResult?.planId || !iqFlow?.planResult?.planHash) return;
    if (iqFlowActionRef.current) return;

    iqFlowActionRef.current = true;
    setIqFlowBusy(true);
    setIqFlow((current: any) => current ? {
      ...current,
      stage: "EXECUTING",
      message: "Enviando una sola confirmacion final a IQ.",
    } : current);

    try {
      const executionResult = await executePagoApplicationIqPlan({
        planId: iqFlow.planResult.planId,
        planHash: iqFlow.planResult.planHash,
        confirmExecution: true,
      });
      const stage = getIqFlowStage(executionResult);

      setIqHumanConfirmed(false);
      setIqFlow((current: any) => current ? {
        ...current,
        executionResult,
        stage,
        message: executionResult?.message || "IQ devolvio un resultado para el lote.",
      } : current);
    } catch (error: any) {
      setIqHumanConfirmed(false);
      setIqFlow((current: any) => current ? {
        ...current,
        stage: "CLIENT_UNKNOWN",
        message: error?.message || "No se pudo confirmar el resultado del callable. Consulta el estado antes de cualquier reintento.",
      } : current);
    } finally {
      iqFlowActionRef.current = false;
      setIqFlowBusy(false);
    }
  };

  const openExistingIqApplicationFlow = async (pago: any) => {
    if (!pago?.id || iqFlowActionRef.current) return;

    iqFlowActionRef.current = true;
    setIqFlowBusy(true);
    setIqHumanConfirmed(false);
    setIqFlowOpen(true);
    setIqFlow({
      pago,
      stage: "PREPARING",
      message: "Recuperando la reserva y el plan IQ del pago.",
      planResult: null,
      executionResult: null,
    });

    try {
      const planResult = await resumePagoApplicationIqPlan({ pagoId: pago.id });
      setIqFlow((current: any) => current ? {
        ...current,
        planResult,
        stage: getIqFlowStage(planResult),
        message: "Flujo IQ recuperado. Revisa el plan antes de continuar.",
      } : current);
    } catch (error: any) {
      setIqFlow((current: any) => current ? {
        ...current,
        stage: "PREPARATION_ERROR",
        message: error?.message || "No se pudo recuperar el flujo IQ del pago.",
      } : current);
    } finally {
      iqFlowActionRef.current = false;
      setIqFlowBusy(false);
    }
  };

  const sendPagoNote = async () => {
    if (noteSending) return;

    const text = newNote.trim();
    if (!notesFor?.id || !text) return;

    setNoteSending(true);

    try {
      await globalLoading.run(undefined, async () => {
        await addPagoNota({
          pagoId: notesFor.id,
          text,
        });
        setNewNote("");
        notesState.refresh();
      });
    } catch (e: any) {
      setPageMsg(e?.message || "No se pudo guardar la nota.");
    } finally {
      setNoteSending(false);
    }
  };

  async function runConfirmAction() {
    if (!confirmAction || confirmBusy) return;

    setConfirmBusy(true);
    try {
      await globalLoading.run(undefined, async () => {
        await confirmAction.onConfirm();
        setConfirmAction(null);
      });
    } finally {
      setConfirmBusy(false);
    }
  }
  if (!canViewPagos) {
    return (
      <div className="w-[98%] mx-auto py-10 text-slate-400">
        No tienes acceso a Pagos.
      </div>
    );
  }

  return (
    <div
      className={`relative w-full min-w-0 py-4 text-white font-normal${matEmbedRef.current ? " mat-embedded-page mat-embedded-payment" : ""}${matCreateOnly ? " mat-native-create-only" : ""}`}
      onDragEnter={(e) => {
        if (e.defaultPrevented) return;
        e.preventDefault();
        if (!canCreatePagos || openNewPago || saving) return;
        setIsPagoPageDragging(true);
      }}
      onDragOver={(e) => {
        if (e.defaultPrevented) return;
        e.preventDefault();
        if (!canCreatePagos || openNewPago || saving) return;
        setIsPagoPageDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.defaultPrevented) return;
        const nextTarget = e.relatedTarget as Node | null;
        if (!nextTarget || !e.currentTarget.contains(nextTarget)) {
          setIsPagoPageDragging(false);
        }
      }}
      onDrop={(e) => {
        if (e.defaultPrevented) return;
        e.preventDefault();
        setIsPagoPageDragging(false);

        if (!canCreatePagos || openNewPago || saving) return;

        const files = Array.from(e.dataTransfer.files || []);
        void analyzeReceiptBatch(files);
      }}
    >
      {isPagoPageDragging ? (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center border-2 border-dashed border-[#0063C4]/60 bg-[#0063C4]/10 p-6">
          <div className="rounded-2xl border border-[#0063C4]/50 bg-[#0b1220]/95 px-6 py-5 text-center shadow-2xl shadow-black/40">
            <div className="text-[14px] font-normal text-white">
              Suelta uno o varios comprobantes de pago aqui
            </div>
            <div className="mt-1 text-[12px] text-slate-400">
              PAY0 analizara el lote y te mostrara cada comprobante por separado
            </div>
          </div>
        </div>
      ) : null}

      {canCreatePagos && !matCreateOnly && <PagosSinSolicitudPanel />}

      {canCreatePagos && <label className="mb-2 block text-xs text-slate-300">
        Tipo predeterminado para comprobantes (recordar en este navegador)
        <select aria-label="Tipo predeterminado para comprobantes" value={receiptDefaultKey} disabled={!operationTypesLoaded}
          className="ml-2 rounded border border-white/10 bg-[#161d2b] px-2 py-1"
          onChange={event => {
            const key = validReceiptOperationPreference(event.target.value, receiptTypeChoices);
            setReceiptDefault({ scope: receiptPreferenceScope, key });
            if (!receiptPreferenceScope) return;
            try { if (key) localStorage.setItem(receiptPreferenceScope, key); else localStorage.removeItem(receiptPreferenceScope); } catch { /* Session-only choice if storage is unavailable. */ }
          }}><option value="">Sin predeterminado; resolver en el servidor</option>{receiptTypeChoices.map(row => <option key={row.key} value={row.key}>{row.name}</option>)}</select>
      </label>}

      <header className="mb-2 grid min-w-0 grid-cols-1 gap-1.5 2xl:grid-cols-[380px_minmax(0,1fr)_auto] 2xl:items-center">
        <div className="relative w-full min-w-0 2xl:w-[380px]">
          <Search className="absolute left-3 top-2.5 text-slate-500" size={14} />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Buscar por pago o cliente..."
            className="h-9 w-full rounded-xl border border-white/10 bg-[#161d2b] py-2 pl-9 text-[11px] outline-none"
          />
        </div>

        <DateScopeBar
          className="min-w-0 w-full 2xl:flex-1"
          mode={mode}
          baseDate={baseDate}
          customRange={customRange}
          onModeChange={(m) => {
            setMode(m);
            if (m !== "custom") {
              setCustomRange({});
              setBaseDate(new Date());
            }
          }}
          onNavigate={(direction) => setBaseDate((prev) => shiftBaseDate(mode, prev, direction))}
          onCustomRangeChange={(rangeValue) => {
            setCustomRange(rangeValue);
            if (rangeValue.start && rangeValue.end) {
              setMode("custom");
            }
          }}
        />

        {canCreatePagos && (
          <button
            onClick={openNewPagoModal}
            className="h-9 w-full rounded-xl bg-sky-500 px-4 text-[11px] font-normal text-black transition hover:bg-sky-400 2xl:w-auto 2xl:shrink-0"
          >
            + Nuevo Pago
          </button>
        )}
      </header>

      {(isSuperAdmin(role) || isAdmin(role)) && <div className="mb-2 flex flex-wrap items-center gap-2"><RecordCreatorFilter value={creatorUid} onChange={setCreatorUid} options={creatorOptions} /></div>}
      {iqFlow && !iqFlowOpen && iqFlow.pay0Result && (
        <div role="status" className="flex items-center justify-between gap-3 rounded-xl border border-sky-500/20 bg-sky-500/10 px-4 py-3 text-xs text-sky-100">
          <span>{iqFlow.message}</span>
          <button
            type="button"
            disabled={iqFlowBusy}
            onClick={() => setIqFlowOpen(true)}
            className="shrink-0 rounded-lg border border-sky-400/30 px-3 py-2 hover:bg-sky-500/20 disabled:opacity-50"
          >
            {iqFlowBusy ? "Preparando IQ…" : "Revisar aplicación IQ"}
          </button>
        </div>
      )}

      {pageMsg && (
        <div className="mb-4 rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm text-slate-200">
          {pageMsg}
        </div>
      )}
      <div className="pay0-pagos-table-wrap w-full min-w-0 rounded-2xl border border-white/5 bg-[#161d2b] shadow-2xl overflow-x-auto">
        <table className="pay0-pagos-main-table pay0-table w-full text-left min-w-[1470px]">
          <colgroup className="pay0-pagos-colgroup">{/* H4-D67-A4_CANONICAL_15_COLUMNS */}
            <col className="pay0-col-folio" />
            {(isSuperAdmin(role) || isAdmin(role)) && <col className="pay0-col-usuario" />}
            {/* IQ2G_H4_D43G_PAGOS_IQ_COLS_AFTER_FOLIO */}
            <col className="pay0-col-iq-folio" />
            <col className="pay0-col-relacion" />
            <col className="pay0-col-iq-status" />
            <col className="pay0-col-fecha" />
            <col className="pay0-col-cliente" />
            <col className="pay0-col-empresa" />
            <col className="pay0-col-monto" />
            <col className="pay0-col-aplicado" />
            <col className="pay0-col-disponible" />
            <col className="pay0-col-pendientes" />
            <col className="pay0-col-doc" />
            <col className="pay0-col-nota" />
            <col className="pay0-col-estatus" />
            <col className="pay0-col-acciones" />
          </colgroup>
          <thead className="uppercase">
            <tr className="pay0-table-head-row">
              {[
                { label: "Folio", key: "id" },
                ...((isSuperAdmin(role) || isAdmin(role)) ? [{ label: "Usuario", key: "creatorName" }] : []),
                // IQ2G_H4_D43G_PAGOS_IQ_HEADERS_AFTER_FOLIO
                { label: "Folio IQ", key: "iqDepositFolio" },
                { label: "Relacion", key: "montoAplicado" },
                { label: "Estado IQ", key: "iqDepositReconciliationStatus" },
                { label: "Fecha", key: "createdAt" },
                { label: "Cliente", key: "clienteNombre" },
                { label: "Empresa", key: "empresaNombre" },
                { label: "Monto", key: "montoTotal" },
                { label: "Aplicado", key: "montoAplicado" },
                { label: "Disponible", key: "montoDisponible" },
              ].map((h) => (
                <th
                  key={h.key}
                  className={`p-3 cursor-pointer hover:text-sky-400 !text-[13px] ${["Monto", "Aplicado", "Disponible"].includes(h.label) ? "pay0-balance-heading" : ""} ${["Folio", "Usuario", "Cliente", "Empresa"].includes(h.label) ? "text-left" : "text-center"} !py-[6px] font-normal`}
                  onClick={() =>
                    setSortConfig((prev) => ({
                      key: h.key,
                      dir: prev.key === h.key && prev.dir === "asc" ? "desc" : "asc",
                    }))
                  }
                >
                  <div className={`flex items-center gap-1 ${["Folio", "Usuario", "Cliente", "Empresa"].includes(h.label) ? "justify-start" : "justify-center"}`}>
                    {h.label}
                    {sortConfig.key === h.key &&
                      (sortConfig.dir === "asc" ? <ChevronUp size={10} /> : <ChevronDown size={10} />)}
                  </div>
                </th>
              ))}
              <th className="pay0-th text-center !text-[13px] !py-[6px] font-normal">Pendientes</th><th className="pay0-th pay0-pagos-docs-cell text-center !text-[13px] !py-[6px] font-normal">Docs / IQ</th><th className="pay0-th text-center !text-[13px] !py-[6px] font-normal">Nota</th><th className="pay0-th text-center !text-[13px] !py-[6px] font-normal">Estatus</th><th className="pay0-th pay0-pagos-actions-cell text-center !text-[13px] !py-[6px] font-normal">Acciones</th></tr>
          </thead>

          <tbody className="[&>tr:nth-child(odd)]:bg-white/[0.025] [&>tr:nth-child(even)]:bg-slate-950/20">
            {loadingPagos ? (
              <tr><td colSpan={(isSuperAdmin(role) || isAdmin(role)) ? 16 : 15} className="pay0-empty-cell">
                  Cargando pagos...
                </td></tr>
            ) : pagosFiltradosOrdenados.length === 0 ? (
              <tr><td colSpan={(isSuperAdmin(role) || isAdmin(role)) ? 16 : 15} className="p-4 text-[12px] italic text-slate-500">
                  no hay registros para este periodo
                </td></tr>
            ) : (
              pagosFiltradosOrdenados.map((p, index) => {
                const status = String(p?.status || "REGISTRADO").toUpperCase();
                const foliosPendientes = getFoliosPendientesByPago(p);
                const aplicacionesPago = pagoAplicaciones.filter((x) => String(x?.pagoId || "") === String(p.id));
                const iqApplicationBlocking = isIqPaymentApplicationBlocking(p);
                const iqApplicationStatus = String(p?.iqPaymentApplicationStatus || "").toUpperCase();
                const iqApplicationExecutionStatus = String(p?.iqPaymentApplicationExecutionStatus || "").toUpperCase();
                const iqApplicationId = String(p?.iqPaymentApplicationId || "").trim();
                const hasIqApplicationFlow = !!(
                  p?.lastPaymentApplicationReservationId ||
                  p?.iqPaymentApplicationReservationId ||
                  p?.iqPaymentApplicationPlanId
                );
                const iqApplicationFolioPending =
                  iqApplicationStatus === "IQ_APPLIED" &&
                  iqApplicationExecutionStatus === "SUCCEEDED" &&
                  !iqApplicationId;
                const canResumeIqApplication =
                  hasIqApplicationFlow &&
                  (iqApplicationBlocking || iqApplicationFolioPending);

                return (
                  <tr
                    key={p.id}
                    className={`group ${index % 2 === 0 ? "" : ""}`}
                  ><td className="pay0-td-date text-sky-400 text-left"><div>{getPagoFolio(p)}</div>{p?.receiptDuplicateWarning && <div className="mt-0.5 text-[10px] text-amber-300" title={String(p.receiptDuplicateWarning)}>Posible reenvío: revisar</div>}</td>{(isSuperAdmin(role) || isAdmin(role)) && <td className="pay0-td max-w-[118px] truncate text-left text-slate-300" title={recordCreatorLabel(p, creatorOptions)}>{recordCreatorLabel(p, creatorOptions)}</td>}<td className="pay0-td text-sky-200 text-center">{/* IQ2G_H4_D43G_PAGOS_IQ_ROW_AFTER_FOLIO */}<div className="font-mono text-[11px]">{getPagoIqFolio(p)}</div></td>
<td className="pay0-td text-center"><PaymentRelationIndicator payment={p} /></td><td className="pay0-td text-slate-300 text-center"><span className="rounded-full border border-white/10 bg-white/5 px-2 py-1 text-[10px] uppercase text-slate-200">{getPagoIqStatus(p)}</span></td><td className="pay0-td-date text-center">{tsToDateText(p?.createdAt)}</td><td className="pay0-td text-white text-left">
                      <div>{p?.clienteNombre || "---"}</div>
                    </td><td className="pay0-td text-slate-300 text-left">
                      <div>{p?.empresaNombre || "Empresa sin nombre"}</div>
                    </td><CompactBalanceCells amount={money2(p?.montoTotal)} paid={money2(p?.montoAplicado)} pending={money2(p?.montoDisponible)} application /><td className="pay0-td text-center">
                      {foliosPendientes.length === 0 ? (
                        <span className="text-slate-500">Sin pendientes</span>
                      ) : (
                        <div className="flex flex-wrap gap-1">
                          {foliosPendientes.slice(0, 0).map((s) => (
                            <span
                              key={s.id}
                              className="rounded-full border border-sky-500/20 bg-sky-500/10 px-2 py-1 text-[10px] text-sky-300"
                              title={`Pendiente: $${toCurrency(getSolicitudPendiente(s))}`}
                            >
                              {s.folio}
                            </span>
                          ))}
                          {foliosPendientes.length > 0 && (
                              <div className="relative flex justify-center">
                                <button
                                  type="button"
                                  className="mx-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full border border-sky-400/20 bg-sky-500/10 px-1.5 text-center text-[10px] font-normal leading-none text-sky-300 transition hover:bg-sky-500/20 hover:text-sky-100"
                                  title={foliosPendientes
                                    .map((s) => `${s.folio || "Solicitud sin folio"}: $${toCurrency(getSolicitudPendiente(s))}`)
                                    .join("\n")}
                                  aria-label={`${foliosPendientes.length} folios pendientes`}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    const key = String(p?.id || getPagoFolio(p));
                                    setPendingOpenPagoId((prev) => (prev === key ? "" : key));
                                  }}
                                >
                                  {foliosPendientes.length}
                                </button>

                                {pendingOpenPagoId === String(p?.id || getPagoFolio(p)) ? (
                                  <div className="absolute left-1/2 top-7 z-40 w-[280px] -translate-x-1/2 rounded-2xl border border-sky-400/20 bg-[#0b1220] p-3 text-left shadow-2xl shadow-black/50">
                                    <div className="mb-2 flex items-center justify-between gap-2 border-b border-white/10 pb-2">
                                      <span className="text-[11px] uppercase tracking-[0.12em] text-sky-200">
                                        Folios pendientes
                                      </span>
                                      <span className="rounded-full border border-sky-400/20 bg-sky-500/10 px-2 py-0.5 text-[10px] text-sky-200">
                                        {foliosPendientes.length}
                                      </span>
                                    </div>

                                    <div className="max-h-44 space-y-1 overflow-y-auto pr-1">
                                      {foliosPendientes.map((s) => (
                                        <div
                                          key={s.id || s.folio}
                                          className="flex items-center justify-between gap-3 rounded-xl border border-white/5 bg-white/[0.03] px-2 py-1.5"
                                        >
                                          <span className="max-w-[150px] truncate font-mono text-[11px] text-sky-300">
                                            {s.folio || "Solicitud sin folio"}
                                          </span>
                                          <span className="whitespace-nowrap font-mono text-[11px] text-amber-300">
                                            ${toCurrency(getSolicitudPendiente(s))}
                                          </span>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                ) : null}
                              </div>
                            )}
                        </div>
                      )}
                    </td><td className="pay0-td pay0-pagos-docs-cell text-center">
                      {canManagePagoDocs ? (
                        <button
                          type="button"
                          title={status === "RECHAZADO" || status === "CANCELADO" ? "Subir nuevo comprobante" : "Abrir documentos del pago"}
                          aria-label={status === "RECHAZADO" || status === "CANCELADO" ? "Nuevo comprobante" : "Docs"}
                          onClick={() => setPagoDocsFor(p)}
                          className={`inline-flex items-center justify-center rounded-full border border-dashed p-0.5 transition disabled:cursor-not-allowed disabled:opacity-40 ${status === "RECHAZADO" || status === "CANCELADO" ? "border-amber-400 text-amber-300 hover:bg-amber-400/10" : "border-sky-400 text-sky-400 hover:bg-sky-400/10"}`}
                          disabled={actionId === p.id}
                        >
                          <Plus size={10} aria-hidden="true" />
                        </button>
                      ) : (
                        <span className="text-slate-600">---</span>
                      )}
                    </td><td className="pay0-td text-center">
                      <button
                        title="Notas"
                        onClick={() => setNotesFor(p)}
                        className={`transition-all ${p?.hasUnreadMsg ? "text-yellow-400 animate-[pulse_1.5s_infinite]" : "text-slate-500 hover:text-yellow-400"}`}
                      >
                        <MessageSquarePlus size={18} />
                      </button>
                    </td><td className="pay0-td text-center">
                      <span
                        className={`inline-flex h-6 min-w-[145px] items-center justify-center rounded-full border px-3 py-1 text-[10px] uppercase tracking-tighter ${statusClass(status)}`}
                      >
                        {status}
                      </span>
                      {automaticPaymentReviewMessage(p.automaticApplication) && <div className="mt-1 text-[10px] text-amber-300"
                        title={automaticPaymentReviewMessage(p.automaticApplication)}>
                        Aplicación por revisar · manual disponible
                        <span className="sr-only">: {automaticPaymentReviewMessage(p.automaticApplication)}</span>
                      </div>}
                    </td><td className="pay0-td pay0-pagos-actions-cell text-center">
                      <div className="flex justify-end gap-2 opacity-50 transition-opacity group-hover:opacity-100">

                        {canConciliatePagos && status === "REGISTRADO" && (
                          <button
                            title="Enviar a conciliacion"
                            onClick={() => moveToConciliacion(p.id)}
                            className="rounded p-1 text-amber-400 hover:bg-amber-500/10"
                            disabled={actionId === p.id}
                          >
                            <Send size={16} />
                          </button>
                        )}

                        {canCancelPagos && status === "REGISTRADO" && (
                          <button
                            title="Cancelar pago"
                            onClick={() => requestCancelarPago(p.id)}
                            className="rounded p-1 text-rose-300 hover:bg-rose-500/10"
                            disabled={actionId === p.id}
                          >
                            <X size={16} />
                          </button>
                        )}

                        {(canConciliatePagos || canCancelPagos) && status === "CONCILIACION_PENDIENTE" && (
                          <>
                            {canConciliatePagos ? (
                              <button
                                title="Conciliar pago"
                                onClick={() => conciliarPago(p.id)}
                                className="rounded p-1 text-emerald-400 hover:bg-emerald-500/10"
                                disabled={actionId === p.id}
                              >
                                <ShieldCheck size={16} />
                              </button>
                            ) : null}

                            {canCancelPagos || canConciliatePagos ? (
                              <button
                                title="Rechazar pago"
                                onClick={() => requestRechazarPago(p.id)}
                                className="rounded p-1 text-rose-400 hover:bg-rose-500/10"
                                disabled={actionId === p.id}
                              >
                                <Ban size={16} />
                              </button>
                            ) : null}

                            {canCancelPagos ? (
                              <button
                                title="Cancelar pago"
                                onClick={() => requestCancelarPago(p.id)}
                                className="rounded p-1 text-rose-300 hover:bg-rose-500/10"
                                disabled={actionId === p.id}
                              >
                                <X size={16} />
                              </button>
                            ) : null}
                          </>
                        )}                        {aplicacionesPago.length > 0 && (
                          <button
                            title="Ver aplicaciones"
                            onClick={() => setViewAplicacionesFor(p)}
                            className="rounded p-1 text-slate-300 hover:bg-white/10 hover:text-white"
                          >
                            <Eye size={16} />
                          </button>
                        )}


                        {canApplyPagos && canResumeIqApplication && (
                          <button
                            title="Continuar aplicacion IQ pendiente"
                            onClick={() => openExistingIqApplicationFlow(p)}
                            className="rounded p-1 text-amber-300 hover:bg-amber-500/10"
                            disabled={actionId === p.id || iqFlowBusy}
                          >
                            <ShieldCheck size={16} />
                          </button>
                        )}

                        {canApplyPagos &&
                          !iqApplicationBlocking &&
                          (status === "CONCILIADO" || status === "APLICADO_PARCIAL") &&
                          money2(p?.montoDisponible || 0) > 0 &&
                          foliosPendientes.length > 0 && (
                            <button
                              title="Aplicar a folios"
                              onClick={() => {
                                applyRequestKeyRef.current = createPagoApplicationIdempotencyKey();
                                setPageMsg("");
                                setApplyFor(p);
                                setApplyAmounts({});
                              }}
                              className="rounded p-1 text-sky-400 hover:bg-sky-500/10"
                              disabled={actionId === p.id}
                            >
                              <Link2 size={16} />
                            </button>
                          )}

                        {canApplyPagos &&
                          !iqApplicationBlocking &&
                          (status === "CONCILIADO" || status === "APLICADO_PARCIAL") &&
                          money2(p?.montoDisponible || 0) > 0 &&
                          foliosPendientes.length === 0 && (
                            <span className="max-w-[180px] text-right text-[10px] leading-tight text-slate-500">
                              {hasPendientesEnOtraEmpresa(p)
                                ? "Las solicitudes pendientes del cliente están en otra empresa"
                                : "Sin solicitudes pendientes de este cliente con esta empresa"}
                            </span>
                          )}
                      </div>
                    </td></tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {hasMorePagos && (
        <div className="mt-3 flex justify-center">
          <button
            type="button"
            onClick={() => void loadPagosPage(true)}
            disabled={loadingMorePagos}
            className="rounded-lg border border-sky-400/30 px-4 py-2 text-xs text-sky-200 hover:bg-sky-400/10 disabled:opacity-50"
          >
            {loadingMorePagos ? "Cargando pagos..." : "Cargar más pagos"}
          </button>
        </div>
      )}

      {receiptBatchOpen && (
        <div role="dialog" aria-modal="true" aria-label="Revisión de comprobantes" className="fixed inset-0 z-[1150] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="relative max-h-[88vh] w-[calc(100vw-2rem)] max-w-5xl overflow-hidden rounded-3xl border border-white/10 bg-[#161d2b] shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
              <div>
                <div className="text-sm font-normal text-white">
                  Comprobantes detectados
                </div>
                <div className="mt-1 text-[11px] text-slate-400">
                  {receiptBatchBusy
                    ? "Analizando hasta 3 comprobantes en paralelo..."
                    : `${receiptBatchItems.length} comprobante(s) en el lote.`}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={
                    receiptBatchBusy ||
                    receiptBatchCreating ||
                    receiptBatchCreationSummary.readyToCreate.length === 0
                  }
                  onClick={() => void createReadyReceiptBatch()}
                  className="rounded-xl bg-white px-4 py-2 text-xs font-semibold text-slate-950 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {receiptBatchCreating
                    ? "CREANDO PAGOS..."
                    : `CREAR ${receiptBatchCreationSummary.readyToCreate.length} PAGO(S)`}
                </button>

                <button
                  type="button"
                  disabled={receiptBatchBusy || receiptBatchCreating}
                  onClick={() => {
                    setReceiptBatchOpen(false);
                    setReceiptBatchItems([]);
                  }}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/10 bg-[#0b1220] text-slate-400 hover:text-white disabled:opacity-40"
                  aria-label="Cerrar lote"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="max-h-[72vh] overflow-y-auto p-4">
              <p className="mb-3 text-xs text-slate-300" role="status">
                Detectados: {receiptBatchItems.filter(row => row.parsed).length} · Identificados: {receiptBatchItems.filter(row => row.parsed?.identification?.status === "READY" || row.createdPagoId).length} ·
                Registrados: {receiptBatchItems.filter(row => row.status === "CREATED").length} · Por revisar: {receiptBatchCreationSummary.needsReview.length} ·
                Con error: {receiptBatchItems.filter(row => ["ERROR", "CREATE_ERROR", "UPLOAD_ERROR"].includes(row.status)).length}
              </p>
              <div className="grid grid-cols-1 gap-3">
                {receiptBatchItems.map((item) => {
                  const parsed = item.parsed || {};
                  const serverPayload = automaticReceiptPayload(parsed.identification, String(item.operationTypeKey || ""));
                  const verified = parsed.identification?.verifiedMatches;
                  const clientName = verified?.client?.name || "Sin cliente verificado";
                  const companyName = verified?.company?.name || "Sin empresa verificada";
                  const missingFields =
                    item.status === "READY"
                      ? getReceiptBatchMissingFields(item)
                      : [];

                  return (
                    <div
                      key={item.key}
                      className="rounded-2xl border border-white/10 bg-[#0b1220] p-4"
                    >
                      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] text-slate-100">
                            {item.file?.name || "Comprobante"}
                          </div>
                          <div className="mt-1 text-[10px] uppercase tracking-wide text-slate-500">
                            {getReceiptBatchStatusLabel(item)}
                          </div>
                          {parsed.identification?.uploadDateFallback && <div className="mt-1 text-xs text-amber-200">
                            Fecha asignada por carga · {parsed.identification.uploadDateFallback}
                          </div>}

                          {(item.status === "READY" || (item.status === "DUPLICATE" && receiptCanReviewRegisteredIdentity(parsed.identification))) && (
                            <div className="mt-3 grid grid-cols-1 gap-2 text-[11px] text-slate-300 md:grid-cols-3">
                              <div className="md:col-span-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                                {(["client", "company"] as const).map(kind => {
                                  const label = kind === "client" ? "Cliente" : "Empresa";
                                  const selectedKey = kind === "client" ? "selectedClientId" : "selectedCompanyId";
                                  const candidates = parsed.identification?.candidates?.[kind] || [];
                                  return <div key={kind}>
                                    <div className="text-slate-500">{label}</div>
                                    <div className="text-slate-100">{kind === "client" ? clientName : companyName}</div>
                                    {verified?.[kind] && <div className="text-[10px] text-emerald-300">{verified[kind].evidence?.includes("USER_SELECTED_AUTHORIZED_CATALOG_ENTRY") ? `${label} seleccionado; acceso validado` : verified[kind].evidence?.includes("LEARNED_ALIAS") ? `${label} reconocido por un registro anterior; revisa que sea correcto` : "Coincidencia determinada por el servidor"}</div>}
                                    {candidates.length > 0 && <select aria-label={`Seleccionar ${label.toLowerCase()}`} disabled={receiptBatchBusy || receiptBatchCreating || item.editingReceipt}
                                      value={item[selectedKey] || verified?.[kind]?.id || ""}
                                      onChange={event => { const value = event.target.value; setReceiptBatchItems(rows => rows.map(row => row.key === item.key ? { ...row, [selectedKey]: value, status: "ANALYZING", parsed: { ...row.parsed, identification: undefined } } : row)); void revalidateReceiptItem({ ...item, [selectedKey]: value }, false); }}
                                      className="mt-2 w-full rounded-lg border border-white/10 bg-slate-950 p-2 text-xs">
                                      <option value="">Selecciona {label.toLowerCase()}</option>
                                      {candidates.map((candidate: any) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
                                    </select>}
                                  </div>;
                                })}
                              </div>
                              {parsed.identification?.status === "REQUIRES_REVIEW" && <p className="md:col-span-3 text-xs text-amber-200">Revisa o selecciona cliente y empresa antes de registrar.</p>}
                              {parsed.semanticReceipt && <div className="md:col-span-3">
                                <ReceiptEvidenceSummary receipt={parsed.semanticReceipt} disabled={receiptBatchBusy || receiptBatchCreating}
                                  onCorrect={parsed.analysisId ? (field, value, correctedField) => correctReceiptField(item, field, value, correctedField) : undefined}
                                  onEditingChange={editingReceipt => setReceiptBatchItems(rows => rows.map(row => row.key === item.key ? { ...row, editingReceipt } : row))} />
                              </div>}

                              <div className="md:col-span-3">
                                <div className="mb-1 text-slate-500">
                                  Tipo de operacion
                                </div>
                                <UiSelect
                                  disabled={receiptBatchBusy || receiptBatchCreating || item.editingReceipt}
                                  value={String(item.operationTypeKey || "")}
                                  onChange={(value) => {
                                    setReceiptBatchItems(rows => rows.map(row => row.key === item.key ? { ...row, operationTypeKey: value, parsed: { ...row.parsed, identification: undefined } } : row));
                                    void revalidateReceiptItem({ ...item, operationTypeKey: value });
                                  }}
                                  options={operationTypes.map((x: any) => ({
                                    value: String(x.key || x.id),
                                    label: String(x.name || x.key || "Operación sin nombre"),
                                  }))}
                                  placeholder="Selecciona tipo de operacion..."
                                />
                                <button type="button" className="mt-2 rounded-lg border border-white/10 px-3 py-1.5 text-xs disabled:opacity-40"
                                  disabled={receiptBatchBusy || receiptBatchCreating || item.editingReceipt}
                                  onClick={() => void revalidateReceiptItem(item, true)}>Revalidar datos</button>
                                <p className="mt-1 text-[11px] text-slate-500">El tipo de operación determina los costos y no se deduce del comprobante.</p>

                                {missingFields.length > 0 && (
                                  <div className="mt-2 text-[11px] text-amber-300">
                                    Pendiente: {missingFields.join(", ")}.
                                  </div>
                                )}
                              </div>
                            </div>
                          )}

                          {item.duplicateWarning && (
                            <div className="mt-2 text-[11px] text-amber-300">{String(item.duplicateWarning)}</div>
                          )}

                          {["ERROR", "CREATE_ERROR", "UPLOAD_ERROR", "DUPLICATE"].includes(
                            item.status,
                          ) && (
                            <div className="mt-2 text-[11px] text-rose-300">
                              {item.error || "No se pudo analizar."}
                            </div>
                          )}
                        </div>

                        {["UPLOAD_ERROR", "CREATE_ERROR"].includes(item.status) && <button type="button"
                          className="rounded-xl border border-white/10 px-3 py-2 text-xs disabled:opacity-40"
                          disabled={receiptBatchBusy || receiptBatchCreating} onClick={() => void revalidateReceiptItem(item, true)}>Revalidar datos</button>}
                        <button
                          type="button"
                          disabled={receiptBatchBusy || receiptBatchCreating || !canCreatePagos || item.editingReceipt || item.status === "CREATED" || (item.status !== "READY" && !parsed.identification?.receiptPending) || (!serverPayload && !parsed.identification?.receiptPending)}
                          onClick={() => void confirmReceiptItem(item)}
                          className="rounded-xl border border-sky-400/30 bg-sky-500/15 px-4 py-2 text-[11px] text-sky-100 hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {parsed.identification?.receiptPending ? "Adjuntar comprobante pendiente" : "Confirmar y registrar"}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
      {confirmAction && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md overflow-hidden rounded-3xl border border-white/10 bg-[#161d2b] shadow-2xl">
            <div className="border-b border-white/10 bg-white/5 px-6 py-4">
              <div className="text-base font-normal text-slate-100">{confirmAction.title}</div>
              <div className="mt-2 text-sm text-slate-400">{confirmAction.message}</div>
            </div>

            <div className="flex items-center justify-end gap-3 px-6 py-4">
              <button
                type="button"
                onClick={() => !confirmBusy && setConfirmAction(null)}
                disabled={confirmBusy}
                className="rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-xs font-normal uppercase text-slate-300 transition-all hover:bg-white/10 disabled:opacity-50"
              >
                Cancelar
              </button>

              <button
                type="button"
                onClick={runConfirmAction}
                disabled={confirmBusy}
                className={
                  confirmAction.danger
                    ? "rounded-xl border border-rose-400/20 bg-rose-500/10 px-4 py-2 text-xs font-normal uppercase text-rose-300 transition-all hover:bg-rose-500/20 disabled:opacity-50"
                    : "rounded-xl border border-sky-400/30 bg-sky-500/20 px-4 py-2 text-xs font-normal uppercase text-sky-100 transition-all hover:bg-sky-500/25 disabled:opacity-50"
                }
              >
                {confirmBusy ? "Procesando..." : confirmAction.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
      {openNewPago && (
        <div
          className="fixed inset-0 z-[1200] flex items-center justify-center overflow-x-hidden bg-black/80 p-4 backdrop-blur-sm"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              closeNewPagoModal();
            }
          }}
        >
          <div className="relative max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-[420px] overflow-y-auto rounded-3xl border border-white/10 bg-[#161d2b] p-6 shadow-2xl">
            <h2 className="mb-4 text-lg font-black text-white">Nuevo pago</h2>
            <button
              type="button"
              onClick={closeNewPagoModal}
              disabled={saving}
              className="absolute right-4 top-4 z-20 inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/10 bg-[#0b1220] text-slate-400 shadow-lg shadow-black/40 transition hover:bg-white/5 hover:text-white disabled:opacity-50"
              aria-label="Cerrar"
              title="Cerrar"
            >
              <X size={16} strokeWidth={1.9} />
            </button>

            {pageMsg && (
              <div className="mb-4 rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-[13px] text-slate-200">
                {pageMsg}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 text-[13px] text-slate-300">
              <UiSelect
                menuMode="inline"
                value={selectedClientId}
                onChange={(value) => {
                  setSelectedClientId(value);
                  setSelectedCompanyId("");
                }}
                options={clientOptions}
                placeholder="Selecciona un cliente..."
              />

              <UiSelect
                menuMode="inline"
                value={selectedCompanyId}
                onChange={setSelectedCompanyId}
                options={companyOptions}
                placeholder="Selecciona una empresa..."
              />

              <UiSelect
                menuMode="inline"
                value={selectedOperationTypeKey}
                onChange={setSelectedOperationTypeKey}
                options={operationTypes.map((x: any) => ({
                  value: String(x.key || x.id),
                  label: String(x.name || x.key || "Operación sin nombre"),
                }))}
                placeholder="Selecciona tipo de operacion..."
              />

              <input
                aria-label="Monto total"
                value={isMontoTotalFocused ? normalizeMoneyInput(montoTotal) : formatMoneyInput(montoTotal)}
                onFocus={() => setIsMontoTotalFocused(true)}
                onBlur={() => {
                  setMontoTotal((prev) => normalizeMoneyInput(prev));
                  setIsMontoTotalFocused(false);
                }}
                onChange={(e) => setMontoTotal(normalizeMoneyInput(e.target.value))}
                className="w-full rounded-xl border border-white/10 bg-[#0b1220] px-4 py-3 text-[14px] text-slate-100 outline-none"
                placeholder="0.00"
                inputMode="decimal"
              />

              <input
                type="date"
                aria-label="Fecha pago"
                value={fechaPago}
                onChange={(e) => setFechaPago(e.target.value)}
                className="w-full rounded-xl border border-white/10 bg-[#0b1220] px-4 py-3 text-[13px] text-slate-100 outline-none [color-scheme:dark]"
              />

              <div className="grid grid-cols-[1fr_auto] gap-2">
                <input
                  type="time"
                  step="1"
                  aria-label="Hora pago"
                  value={paymentTime}
                  onChange={(e) => setPaymentTime(e.target.value.length === 5 ? `${e.target.value}:00` : e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-[#0b1220] px-4 py-3 text-[13px] text-slate-100 outline-none [color-scheme:dark]"
                />
                <span className="self-center text-[11px] text-slate-400">Si no aparece: 12:00:00</span>
              </div>

              <UiSelect
                menuMode="inline"
                value={moneda}
                onChange={setMoneda}
                options={currencyOptions}
                placeholder="Selecciona moneda..."
              />
              <UiSelect
                menuMode="inline"
                value={paymentForm}
                onChange={setPaymentForm}
                options={[{ value: "01", label: "01 · Efectivo" }, { value: "02", label: "02 · Cheque nominativo" }, { value: "03", label: "03 · Transferencia" }, { value: "04", label: "04 · Tarjeta de crédito" }, { value: "28", label: "28 · Tarjeta de débito" }, { value: "29", label: "29 · Tarjeta de servicios" }]}
                placeholder="Forma SAT del pago (para complemento)..."
              />
              <label
                className={`block cursor-pointer rounded-2xl border border-dashed px-4 py-4 text-[12px] transition ${
                  comprobantePagoDragActive
                    ? "border-sky-300 bg-sky-500/15 shadow-lg shadow-sky-950/20"
                    : "border-sky-400/30 bg-[#0b1220] hover:border-sky-400/60"
                } ${saving ? "cursor-not-allowed opacity-60" : ""}`}
                onDragEnter={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!saving) setComprobantePagoDragActive(true);
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!saving) setComprobantePagoDragActive(true);
                }}
                onDragLeave={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  setComprobantePagoDragActive(false);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setComprobantePagoDragActive(false);
                  if (saving) return;
                  selectPagoReceiptFile(event.dataTransfer.files?.[0] || null);
                }}
              >
                {/* IQ2G_H4_D40C_NUEVO_PAGO_COMPROBANTE_UI */}
                <div className="mb-2 flex items-center justify-between gap-3">
                  <span className="uppercase tracking-[0.12em] text-slate-400">Comprobante de pago *</span>
                  <span className="text-[10px] text-slate-500">PDF/JPG/PNG · MAX 1 MB</span>
                </div>

                <input
                  type="file"
                  accept="application/pdf,image/*,.pdf,.jpg,.jpeg,.png,.webp"
                  disabled={saving}
                  onChange={(event) => selectPagoReceiptFile(event.target.files?.[0] || null)}
                  className="hidden"
                />

                <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-3 text-center text-[12px] text-slate-200">
                  <div className="font-normal text-slate-100">
                    {comprobantePagoFile
                      ? comprobantePagoFile.name
                      : comprobantePagoDragActive
                        ? "Suelta el comprobante aqui"
                        : "Arrastra el comprobante aqui o haz clic para seleccionar"}
                  </div>
                  <div className="mt-1 text-[10px] text-slate-500">
                    PDF, JPG, PNG o WEBP. Maximo 1 MB.
                  </div>
                </div>
              </label>

              <button
                type="button"
                onClick={onCreatePago}
                disabled={saving}
                title={pagoFormTooltip || undefined}
                className={
                  isPagoFormComplete
                    ? "rounded-xl border border-[#0063C4]/40 bg-[#0063C4]/25 px-5 py-3 text-[13px] font-normal uppercase text-sky-100 transition hover:bg-[#0063C4]/35 disabled:opacity-50"
                    : "rounded-xl border border-amber-400/30 bg-amber-500/20 px-5 py-3 text-[13px] font-normal uppercase text-amber-100 transition hover:bg-amber-500/25 disabled:opacity-50"
                }
              >
                {saving ? "Guardando..." : isPagoFormComplete ? "Crear Pago" : "Campos incompletos"}
              </button>
            </div>
          </div>
        </div>
      )}
      {applyFor && (
        <div className="fixed inset-0 z-[1250] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-6xl rounded-3xl border border-white/10 bg-[#161d2b] p-6 shadow-2xl">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-sm font-normal text-white">Aplicar pago a folios pendientes</div>
                <div className="text-[11px] text-slate-400">
                  {getPagoFolio(applyFor)} - {applyFor?.clienteNombre || "---"} - Disponible: ${toCurrency(applyFor?.montoDisponible)}
                </div>
                {applyFor?.receiptDuplicateWarning && (
                  <div className="mt-1 text-[11px] text-amber-300">{String(applyFor.receiptDuplicateWarning)}</div>
                )}
              </div>

              <button
                onClick={() => {
                  if (actionId === applyFor?.id) return;
                  applyRequestKeyRef.current = "";
                  setApplyFor(null);
                  setApplyAmounts({});
                }}
                disabled={actionId === applyFor?.id}
                className="text-slate-400 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                <X size={18} />
              </button>
            </div>

            {foliosAplicables.length === 0 ? (
              <div className="mt-4 rounded-2xl border border-white/10 bg-black/20 p-4 text-sm text-slate-400">
                {isPagoIqLinked(applyFor)
                  ? "No hay solicitudes pendientes con folio IQ vinculado para este pago."
                  : "Este cliente ya no tiene folios pendientes por liquidar."}
              </div>
            ) : (
              <>
                <div className="mt-4 overflow-x-auto rounded-2xl border border-white/10">
                  <table className="pay0-pagos-inner-table min-w-[1100px] w-full text-left">
                    <thead>
                      <tr><th className="p-3">Folio PAY0</th>{canViewIqFolios && <th className="p-3">Folio IQ</th>}<th className="p-3">Monto</th><th className="p-3">Abonado</th><th className="p-3">Pendiente</th><th className="p-3">Aplicar</th><th className="p-3 text-right">Rapido</th></tr>
                    </thead>
                    <tbody>
                      {foliosAplicables.map((s) => {
                        const pendiente = getSolicitudPendiente(s);



  return (
                          <tr key={s.id} className="border-b border-white/5 text-[11px] text-white"><td className="p-3">
                              <div className="font-mono text-sky-400">{s?.folio || "Solicitud sin folio"}</div>
                              <div className="mt-0.5 text-[10px] text-slate-500">{s?.clienteNombre || "---"}</div>
                            </td>{canViewIqFolios && (
                              <td className="p-3">
                                <div className="font-mono text-cyan-300">
                                  {getSolicitudIqFolioVisible(s) || "---"}
                                </div>
                              </td>
                            )}<td className="p-3 text-center font-mono">${toCurrency(s?.monto)}</td><td className="p-3 text-center font-mono text-emerald-400">${toCurrency(s?.totalAbonado)}</td><td className="p-3 text-center font-mono text-amber-400">${toCurrency(pendiente)}</td><td className="p-3">
                              <input
                                value={applyAmounts[s.id] || ""}
                                inputMode="decimal"
                                onChange={(e) =>
                                  setApplyAmounts((prev) => ({
                                    ...prev,
                                    [s.id]: e.target.value,
                                  }))
                                }
                                className="w-full rounded-xl border border-white/10 bg-black/20 px-3 py-2 text-[12px] text-slate-100 outline-none"
                                placeholder="0.00"
                              />
                            </td><td className="p-3 text-right">
                              <button
                                onClick={() =>
                                  setApplyAmounts((prev) => ({
                                    ...prev,
                                    [s.id]: String(pendiente),
                                  }))
                                }
                                className="rounded-xl border border-sky-500/20 bg-sky-500/10 px-3 py-2 text-[11px] text-sky-300 hover:bg-sky-500/20"
                              >
                                Todo
                              </button>
                            </td></tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {pageMsg && (
                  <div className="mt-4 rounded-2xl border border-amber-400/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
                    {pageMsg}
                  </div>
                )}
                <div className="mt-4 flex items-center justify-between rounded-2xl border border-white/10 bg-black/20 px-4 py-3">
                  <div className="text-sm text-slate-300">
                    Seleccionado: <span className="font-normal text-white">${toCurrency(totalAplicarSeleccionado)}</span>
                  </div>

                  <button
                    onClick={applySelectedFolios}
                    disabled={actionId === applyFor?.id}
                    className="rounded-xl bg-emerald-500 px-4 py-3 text-[12px] font-normal text-black hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {actionId === applyFor?.id ? "Preparando..." : "Aplicar en PAY0 y revisar IQ"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <PagoApplicationIqFlowModal
        open={iqFlowOpen}
        flow={iqFlow}
        busy={iqFlowBusy}
        humanConfirmed={iqHumanConfirmed}
        onHumanConfirmedChange={setIqHumanConfirmed}
        onExecute={executePreparedIqFlow}
        onRetryPreparation={retryIqPreparation}
        onRefreshStatus={refreshIqFlowStatus}
        onDiagnoseMethods={diagnoseIqMethods}
        onClose={() => {
          if (iqFlowBusy) return;
          setIqFlowOpen(false);
          setIqHumanConfirmed(false);
        }}
      />

      {pagoDocsFor && (
        <PagoDocsModal
          open={!!pagoDocsFor}
          pago={pagoDocsFor}
          onClose={() => setPagoDocsFor(null)}
        />
      )}

      {viewAplicacionesFor && (        <div className="fixed inset-0 z-[1280] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="flex h-[80vh] w-full max-w-5xl flex-col rounded-3xl border border-white/10 bg-[#161d2b] shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/10 p-4">
              <div>
                <div className="text-sm font-normal text-white">Aplicaciones del pago</div>
                <div className="text-[11px] text-slate-400">
                  {viewAplicacionesFor?.id} - {viewAplicacionesFor?.clienteNombre || "---"} - {viewAplicacionesFor?.empresaNombre || "---"}
                </div>
              </div>

              <button
                onClick={() => setViewAplicacionesFor(null)}
                className="text-slate-400 hover:text-white"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4">
              {aplicacionesDelPago.length === 0 ? (
                <div className="rounded-2xl border border-white/10 bg-black/20 p-4 text-sm text-slate-400">
                  Este pago todavia no tiene aplicaciones registradas.
                </div>
              ) : (
                <div className="overflow-x-auto rounded-2xl border border-white/10">
                  <table className="pay0-pagos-inner-table min-w-[900px] w-full text-left">
                    <thead>
                      <tr><th className="p-3">Fecha</th><th className="p-3">Solicitud</th><th className="p-3">Cliente</th><th className="p-3">Empresa</th><th className="p-3 text-center">Monto aplicado</th><th className="pay0-th">Complemento</th><th className="pay0-th">Estatus</th></tr>
                    </thead>
                    <tbody>
                      {aplicacionesDelPago.map((a) => (
                        <tr key={a.id} className="border-b border-white/5 text-[11px] text-white"><td className="p-3">{tsToDateText(a?.createdAt)}</td><td className="p-3">
                            <a
                              href={`/solicitudes?q=${encodeURIComponent(a?.folioSolicitud || a?.solicitudId || "")}`}
                              className="font-mono text-sky-400 hover:text-sky-300 hover:underline"
                              title="Abrir solicitud"
                            >
                              {a?.folioSolicitud || "---"}
                            </a>
                          </td><td className="p-3">{a?.clienteNombre || "---"}</td><td className="p-3">{a?.empresaNombre || "---"}</td><td className="p-3 text-center font-mono text-emerald-400">
                            ${toCurrency(a?.montoAplicado || 0)}
                          </td><td className="p-3 text-center">
                            <div className="flex items-center justify-center gap-2">
                              {applicationComplementDocs.filter((doc: any) => doc.applicationId === a.id).map((doc: any) => (
                                <button key={doc.id} type="button" disabled={downloadingComplementId === doc.id}
                                  onClick={() => void downloadApplicationComplement(doc)}
                                  className="rounded-lg border border-sky-400/30 bg-sky-500/10 px-2 py-1 text-[10px] text-sky-200 hover:bg-sky-500/20 disabled:opacity-50">
                                  {String(doc.documentType).endsWith("XML") ? "XML" : "PDF"}
                                </button>
                              ))}
                              {applicationComplementDocs.every((doc: any) => doc.applicationId !== a.id) && <span className="text-slate-500">Pendiente</span>}
                            </div>
                          </td><td className="p-3 text-center">
                            <span className={`inline-flex h-6 min-w-[110px] items-center justify-center rounded-full border px-3 py-1 text-[10px] uppercase tracking-tighter ${aplicacionStatusClass(a)}`}>
                              {aplicacionStatusLabel(a)}
                            </span>
                          </td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {notesFor && (
        <div className="fixed inset-0 z-[1300] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="flex h-[80vh] w-full max-w-3xl flex-col rounded-3xl border border-white/10 bg-[#161d2b] shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/10 p-4">
              <div>
                <div className="text-sm font-normal text-white">Notas del pago</div>
                <div className="text-[11px] text-slate-400">
                  {notesFor?.id} - {notesFor?.clienteNombre || "---"}
                </div>
              </div>

              <button
                onClick={() => {
                  setNotesFor(null);
                  setNewNote("");
                }}
                className="text-slate-400 hover:text-white"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex-1 space-y-3 overflow-y-auto p-4">
              <div className="text-xs text-slate-400">Actualizaciones más recientes primero</div>
              <div className="flex flex-wrap gap-3 text-xs">
                <button type="button" onClick={notesState.refresh} disabled={notesState.loading}>Actualizar</button>
                <button type="button" onClick={notesState.reloadFromStart}>Reiniciar lectura</button>
                <button type="button" onClick={notesState.loadOlder} disabled={!notesState.canLoadOlder}>Cargar anteriores</button>
              </div>
              {notesState.error && <div role="alert" className="text-sm text-amber-300">{notesState.error}</div>}
              {notesState.loading && <div role="status" className="text-xs text-slate-400">Cargando notas...</div>}
              {!notesState.loading && !notesState.error && notesState.notes.length === 0 && <div className="text-sm text-slate-400">Sin mensajes todavía.</div>}
              <div className="text-xs text-slate-500">Última actualización: {notesState.headObservedAt === null ? "Pendiente" : tsToDateTimeText({ seconds: notesState.headObservedAt / 1000 })}</div>
              {notesState.headNotes.map(note => <NoteBubble key={note.id} note={note} myUid={myUid} />)}
              {notesState.retainedNotes.length > 0 && <div className="text-xs text-slate-400">Notas anteriores conservadas. {notesState.refreshPending ? "Actualizando historial..." : "Historial actualizado."}</div>}
              {notesState.retainedNotes.map(note => <NoteBubble key={note.id} note={note} myUid={myUid} />)}
              <div className="text-xs text-slate-500">Historial actualizado: {notesState.windowObservedAt === null ? "Pendiente" : tsToDateTimeText({ seconds: notesState.windowObservedAt / 1000 })}</div>
            </div>

            <div className="border-t border-white/10 p-4">
              <div className="flex gap-2">
                <input
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                  placeholder={noteSending ? "Enviando nota..." : "Escribe una nota..."}
                  disabled={noteSending}
                  className="flex-1 rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-[12px] outline-none disabled:cursor-not-allowed disabled:opacity-60"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (!noteSending) sendPagoNote();
                    }
                  }}
                />
                <button
                  onClick={sendPagoNote}
                  disabled={noteSending || !newNote.trim()}
                  className="rounded-xl bg-sky-500 px-4 py-2 text-[12px] font-normal text-black hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
                  title={noteSending ? "Enviando..." : "Enviar nota"}
                >
                  <Send size={14} />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
