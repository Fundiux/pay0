import { createHash } from "node:crypto";
import { getPagoCoverageState } from "../deposits/foundation";
import { normalizePagoStatus } from "../pagos/domain";
import { getSolicitudCoverageState, normalizeSolicitudBackendStatus } from "../solicitudes/domain";
import { normalizePaymentApplicationBatchInput, type NormalizedPaymentApplicationBatch } from "./domain";
import { hasOpenCancellation } from "../../utils/solicitudCancellationState";
import { isIqDailySyncImport } from "../iq/historicalImportGuard";

type Row = Record<string, any>;
export const AUTOMATIC_APPLICATION_REVISION = "ASTRA_V1";
export const AUTOMATIC_CANDIDATE_LIMIT = 100;
/** An unreferenced payment may differ from the invoice balance by this much. */
export const AMOUNT_TOLERANCE_CENTS = 1;
const clean = (value: unknown) => String(value ?? "").trim();
const upper = (value: unknown) => clean(value).toUpperCase();
const cents = (value: number) => Math.round(value * 100);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Solicitudes created before currency capture carry no moneda; they are MXN,
// as materiality, Hugo and the IQ importer already read them.
const invoiceCurrency = (row: Row) => upper(row.moneda) || "MXN";
const UUID_PATTERN = /^[A-F0-9]{8}-(?:[A-F0-9]{4}-){3}[A-F0-9]{12}$/;
const MEXICO_MONTH = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit" });

function mexicoMonth(value: unknown): string {
  const raw = value as any;
  const date = typeof raw?.toDate === "function" ? raw.toDate() : typeof raw?.seconds === "number" ? new Date(raw.seconds * 1000)
    : raw instanceof Date ? raw : typeof raw === "string" ? new Date(raw) : null;
  return date && Number.isFinite(date.getTime()) ? MEXICO_MONTH.format(date) : "";
}

// paymentDateTimeLocal keeps the date the user entered; fechaPago is that date
// at UTC midnight and would fall into the previous day in Mexico City.
function paymentMonth(pago: Row): string {
  const local = clean(pago.paymentDateTimeLocal);
  return /^\d{4}-\d{2}-\d{2}/.test(local) ? local.slice(0, 7) : mexicoMonth(pago.createdAt);
}

// Mexico City wall-clock time of an instant, as a UTC timestamp so two of them can be subtracted.
const MEXICO_PARTS = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
function mexicoWallClock(value: unknown): number {
  const raw = value as any;
  const date = typeof raw?.toDate === "function" ? raw.toDate() : typeof raw?.seconds === "number" ? new Date(raw.seconds * 1000)
    : raw instanceof Date ? raw : typeof raw === "string" ? new Date(raw) : null;
  if (!date || !Number.isFinite(date.getTime())) return NaN;
  const part = (type: string) => Number(MEXICO_PARTS.formatToParts(date).find(item => item.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
}
function paymentWallClock(pago: Row): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(clean(pago.paymentDateTimeLocal));
  return match ? Date.UTC(+match[1], +match[2] - 1, +match[3], +(match[4] || 0), +(match[5] || 0), +(match[6] || 0)) : mexicoWallClock(pago.createdAt);
}
function previousMonth(month: string): string {
  const [year, number] = month.split("-").map(Number);
  return number === 1 ? `${year - 1}-12` : `${year}-${String(number - 1).padStart(2, "0")}`;
}
/** An invoice from the month before the payment counts as "same period" when it was created at most this many days before it. */
export const MONTH_BOUNDARY_DAYS = 5;

/**
 * Earliest invoice creation the exact-amount rule can accept for this payment (start of the previous month, minus a day for
 * time zones). It bounds the scan of a client with more invoices than AUTOMATIC_CANDIDATE_LIMIT.
 */
export function periodScanStart(pago: Row): Date | null {
  const month = paymentMonth(pago);
  if (!month) return null;
  const [year, number] = previousMonth(month).split("-").map(Number);
  return new Date(Date.UTC(year, number - 1, 1) - 86_400_000);
}

export function automaticPaymentSourceDigest(pago: Row): string {
  return hash([pago.rootId, pago.clienteId, pago.companyId, pago.createdBy,
    pago.automaticApplicationEligible, pago.automaticApplicationRevision, pago.status,
    pago.financialPostingStatus, pago.moneda, pago.referencia, pago.concepto,
    getPagoCoverageState(pago)]);
}

/** A deposit recovered from IQ by the daily sync enters automatic application only while it is this recent (owner, 2026-12-01): older ones may already be settled in IQ. */
export const IQ_IMPORT_AUTOMATIC_WINDOW_DAYS = 30;

/** A live deposit recovered from IQ by the daily sync (never legacy history) that is recent enough to apply by the same rules as a PAY0 pago. */
export function isAutomaticIqImportedPago(pago: Row, now = Date.now()): boolean {
  if (!isIqDailySyncImport(pago)) return false;
  const original = pago.fechaPago ?? pago.originalIqTimestamp ?? pago.createdAt;
  const at = typeof original?.toDate === "function" ? original.toDate().getTime() : typeof original?.seconds === "number" ? original.seconds * 1000 : Date.parse(String(original ?? ""));
  return Number.isFinite(at) && now - at <= IQ_IMPORT_AUTOMATIC_WINDOW_DAYS * 86_400_000;
}
/** The user the application is recorded under: who created the pago, or the responsible user of one brought from IQ. */
export function automaticPaymentActorUid(pago: Row): string {
  return clean(pago.createdBy) || (isIqDailySyncImport(pago) ? clean(pago.adminId) : "");
}

export function isAutomaticPaymentReady(pago: Row, now = Date.now()): boolean {
  const flagged = pago.automaticApplicationEligible === true && pago.automaticApplicationRevision === AUTOMATIC_APPLICATION_REVISION;
  return (flagged || isAutomaticIqImportedPago(pago, now)) &&
    ["CONCILIADO", "APLICADO_PARCIAL"].includes(normalizePagoStatus(pago.status)) &&
    pago.financialPostingStatus === "POSTED" && getPagoCoverageState(pago).available > 0 &&
    !!clean(pago.rootId) && !!clean(pago.clienteId) && !!clean(pago.companyId) && !!automaticPaymentActorUid(pago);
}

// Require the complete fiscal UUID, PAY0 folio, series+invoice folio or an
// unambiguous invoice folio as a separate reference. Fuzzy names and account
// suffixes never match.
function containsReference(reference: string, token: string): boolean {
  if (token.length < 4) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^A-Z0-9])${escaped}(?=$|[^A-Z0-9])`).test(reference);
}

// Clients write the invoice folio without its series: "FAC. 37388", "FACTURA 37388",
// "F37388" or just "37388". A marked folio may be short; a bare one needs four
// digits and is never a year (2025). Leading zeros do not distinguish folios.
const FOLIO_IN_REFERENCE = /(?:^|[^A-Z0-9])(FACTURAS?|FACT|FAC|F)?[\s.:#-]*(\d{2,10})(?=$|[^0-9])/g;
export const invoiceFolioKey = (value: unknown) => clean(value).replace(/^0+(?=\d)/, "");

export function referencedInvoiceFolios(reference: string): string[] {
  const folios = new Set<string>();
  for (const [, marker, digits] of upper(reference).matchAll(FOLIO_IN_REFERENCE)) {
    if (!marker && (digits.length < 4 || /^(?:19|20)\d{2}$/.test(digits))) continue;
    folios.add(invoiceFolioKey(digits));
  }
  return [...folios];
}

function invoiceFiscalBlockReason(invoice: Row): string | null {
  if (hasOpenCancellation(invoice)) return "CANCELLATION_IN_PROGRESS";
  // Fields written by issueFacturamaInvoice, its metadata reconciliation, the
  // IQ XML importer and the manual FACTURA_XML finalizer. A retained UUID never
  // overrides an explicitly non-production source or contradictory identity.
  const environment = upper(invoice.facturamaEnvironment);
  const status = upper(invoice.facturamaAutoDraftStatus);
  const source = upper(invoice.facturaMetadataSource);
  const uuid = upper(invoice.facturaUuid || invoice.uuidCfdi);
  if (["SANDBOX", "TEST"].includes(environment) || /^(SANDBOX|TEST)(_|$)/.test(status) ||
      (uuid && uuid === upper(invoice.facturaUuidSandbox))) return "NON_PRODUCTION_INVOICE";
  if ((environment && environment !== "PRODUCTION") ||
      (source && !["FACTURA_XML", "IQ_INVOICE_ZIP", "FACTURAMA_XML", "FACTURAMA_XML_RECONCILED"].includes(source)) ||
      (source.startsWith("FACTURAMA_") && (environment !== "PRODUCTION" || (status && status !== "PRODUCTION_ISSUED"))) ||
      (invoice.facturaUuid && invoice.uuidCfdi && upper(invoice.facturaUuid) !== upper(invoice.uuidCfdi))) return "AMBIGUOUS_INVOICE_FISCAL_SOURCE";
  return null;
}

export type AutomaticPaymentDecision = {
  status: "READY" | "REQUIRES_REVIEW" | "WAITING";
  reason: string;
  sourceDigest: string;
  matchedCount: number;
  batch: NormalizedPaymentApplicationBatch | null;
};

/**
 * folioLookup: the candidates are only the client's invoices whose folio the
 * reference names (the client has more than AUTOMATIC_CANDIDATE_LIMIT), so an
 * unmatched pago cannot fall back to amount and stays CANDIDATE_LIMIT.
 */
export function decideAutomaticPayment(pagoId: string, pago: Row, candidates: Row[], options: { folioLookup?: boolean; periodScan?: boolean } = {}): AutomaticPaymentDecision {
  const sourceDigest = automaticPaymentSourceDigest(pago);
  const result = (status: AutomaticPaymentDecision["status"], reason: string, matchedCount = 0, batch: NormalizedPaymentApplicationBatch | null = null): AutomaticPaymentDecision =>
    ({ status, reason, sourceDigest, matchedCount, batch });
  if (!isAutomaticPaymentReady(pago)) return result("WAITING", "PAYMENT_NOT_READY");
  if (!options.folioLookup && !options.periodScan && candidates.length > AUTOMATIC_CANDIDATE_LIMIT) return result("REQUIRES_REVIEW", "CANDIDATE_LIMIT");
  const reference = [pago.referencia, pago.concepto].map(upper).filter(Boolean).join(" ");
  const currency = upper(pago.moneda);
  if (!currency) return result("REQUIRES_REVIEW", "MISSING_CURRENCY");
  const sameOwner = candidates.filter(solicitud => solicitud.rootId === pago.rootId && solicitud.clienteId === pago.clienteId &&
    clean(solicitud.companyId || solicitud.empresaId) === clean(pago.companyId) && UUID_PATTERN.test(upper(solicitud.facturaUuid || solicitud.uuidCfdi)));
  let matches = !reference ? [] : sameOwner.filter(solicitud => {
    const uuid = upper(solicitud.facturaUuid || solicitud.uuidCfdi);
    const serie = upper(solicitud.facturaSerie), folio = upper(solicitud.facturaFolio);
    const tokens = [uuid, upper(solicitud.folio), serie && folio ? `${serie}${folio}` : "", serie && folio ? `${serie}-${folio}` : ""];
    return tokens.some(token => containsReference(reference, token));
  });
  if (!matches.length && reference) {
    // A bare folio identifies an invoice only when no other invoice of the
    // client, in any series or status, carries the same number.
    const folios = new Set(referencedInvoiceFolios(reference));
    const byFolio = sameOwner.filter(solicitud => folios.has(invoiceFolioKey(solicitud.facturaFolio)));
    const keys = byFolio.map(solicitud => invoiceFolioKey(solicitud.facturaFolio));
    if (new Set(keys).size !== keys.length) return result("REQUIRES_REVIEW", "AMBIGUOUS_INVOICE_FOLIO", byFolio.length);
    matches = byFolio;
  }
  if (!matches.length && options.folioLookup) return result("REQUIRES_REVIEW", "CANDIDATE_LIMIT");
  if (!matches.length) return decideByExactAmount(pagoId, pago, sameOwner, currency, reference ? "NO_EXACT_INVOICE_REFERENCE" : "MISSING_INVOICE_REFERENCE", result, options.periodScan ? 0 : AMOUNT_TOLERANCE_CENTS);
  const fiscalBlock = matches.map(invoiceFiscalBlockReason).find(Boolean);
  if (fiscalBlock) return result("REQUIRES_REVIEW", fiscalBlock, matches.length);
  // An exact reference to a closed/foreign-currency invoice is a conflict,
  // not permission to redistribute its amount among the other invoices.
  if (matches.some(row => ["RECHAZADA", "CANCELADA", "ELIMINADA", "COMPLETADA"].includes(normalizeSolicitudBackendStatus(row.status)) || getSolicitudCoverageState(row).pending <= 0))
    return result("REQUIRES_REVIEW", "INVOICE_NOT_PAYABLE", matches.length);
  if (matches.some(row => invoiceCurrency(row) !== currency)) return result("REQUIRES_REVIEW", "CURRENCY_MISMATCH", matches.length);
  const distinct = new Set(matches.map(row => upper(row.facturaUuid || row.uuidCfdi)));
  if (distinct.size !== matches.length) return result("REQUIRES_REVIEW", "DUPLICATE_INVOICE_IDENTITY", matches.length);
  const available = cents(getPagoCoverageState(pago).available);
  const pending = matches.map(row => cents(getSolicitudCoverageState(row).pending));
  if (matches.length > 1 && pending.reduce((sum, value) => sum + value, 0) !== available)
    return result("REQUIRES_REVIEW", "MULTIPLE_INVOICES_REQUIRE_ALLOCATION", matches.length);
  if (matches.length === 1 && available > pending[0]) return result("REQUIRES_REVIEW", "AMOUNT_EXCEEDS_INVOICE", 1);
  const batch = normalizePaymentApplicationBatchInput({ pagoId,
    idempotencyKey: `automatic-${AUTOMATIC_APPLICATION_REVISION}-${sourceDigest}`,
    applications: matches.map((row, index) => ({ solicitudId: row.id, montoAplicado: (matches.length === 1 ? available : pending[index]) / 100 })),
  });
  return result("READY", matches.length === 1 ? "EXACT_INVOICE_REFERENCE" : "EXACT_MULTI_INVOICE_TOTAL", matches.length, batch);
}

type DecisionResult = (status: AutomaticPaymentDecision["status"], reason: string, matchedCount?: number, batch?: NormalizedPaymentApplicationBatch | null) => AutomaticPaymentDecision;

// Without an invoice reference the payment is applied in full only to the one
// payable invoice of the same client, company and currency created in the
// payment's month whose pending balance differs from the available amount by at
// most one cent (owner, 2026-11-09). A payment that says only "pago" must never
// land on an old PPD invoice, so earlier months go to review. Any second
// candidate, even one excluded for its fiscal source, stops it.
function decideByExactAmount(pagoId: string, pago: Row, sameOwner: Row[], currency: string, noMatchReason: string, result: DecisionResult, toleranceCents = AMOUNT_TOLERANCE_CENTS): AutomaticPaymentDecision {
  const month = paymentMonth(pago), available = cents(getPagoCoverageState(pago).available);
  if (!month) return result("REQUIRES_REVIEW", noMatchReason);
  const boundaryStart = paymentWallClock(pago) - MONTH_BOUNDARY_DAYS * 86_400_000, paidAt = paymentWallClock(pago), before = previousMonth(month);
  // Same month, or the previous month when the invoice was created within MONTH_BOUNDARY_DAYS before the payment.
  const inPeriod = (row: Row) => {
    const invoiceMonth = mexicoMonth(row.createdAt);
    if (invoiceMonth === month) return true;
    const created = mexicoWallClock(row.createdAt);
    return invoiceMonth === before && Number.isFinite(created) && Number.isFinite(paidAt) && created >= boundaryStart && created <= paidAt;
  };
  const matches = sameOwner.filter(row => inPeriod(row) && invoiceCurrency(row) === currency &&
    Math.abs(cents(getSolicitudCoverageState(row).pending) - available) <= toleranceCents &&
    !["RECHAZADA", "CANCELADA", "ELIMINADA", "COMPLETADA"].includes(normalizeSolicitudBackendStatus(row.status)));
  if (!matches.length) return result("REQUIRES_REVIEW", noMatchReason);
  if (matches.length > 1) return result("REQUIRES_REVIEW", "AMOUNT_MATCHES_MULTIPLE_INVOICES", matches.length);
  const fiscalBlock = invoiceFiscalBlockReason(matches[0]);
  if (fiscalBlock) return result("REQUIRES_REVIEW", fiscalBlock, 1);
  const batch = normalizePaymentApplicationBatchInput({ pagoId,
    idempotencyKey: `automatic-${AUTOMATIC_APPLICATION_REVISION}-${automaticPaymentSourceDigest(pago)}`,
    applications: [{ solicitudId: matches[0].id, montoAplicado: Math.min(available, cents(getSolicitudCoverageState(matches[0]).pending)) / 100 }],
  });
  return result("READY", "EXACT_AMOUNT_SAME_MONTH", 1, batch);
}
