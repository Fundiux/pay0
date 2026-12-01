// Pure rules for the automatic IQ dispersion receipt download. No I/O here so
// the scheduler stays thin and the decisions are testable.

export const RECEIPT_AUTO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const RECEIPT_AUTO_RECHECK_MS = 30 * 60 * 1000;
export const RECEIPT_AUTO_MAX_PER_ROOT = 10;
export const RECEIPT_AUTO_PAGE_SIZE = 50;
export const RECEIPT_AUTO_EXPIRE_PER_RUN = 20;

export type ReceiptAutoDecision =
  | { action: "CHECK" }
  | { action: "EXPIRED" }
  | { action: "SKIP"; reason: string };

function clean(value: unknown): string {
  return String(value ?? "").trim();
}

export function receiptAutoMillis(value: unknown): number {
  if (!value) return 0;
  const candidate = value as { toMillis?: () => number; seconds?: number };
  if (typeof candidate.toMillis === "function") return candidate.toMillis();
  if (typeof candidate.seconds === "number") return candidate.seconds * 1000;
  if (value instanceof Date) return value.getTime();
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function receiptAutoFolio(principal: Record<string, unknown>): string {
  const folio = clean(principal.iqDispersionFolio || principal.iqDispersionId);
  return /^[1-9][0-9]{0,15}$/.test(folio) ? folio : "";
}

// Only a recent dispersion IQ actually generated, with one unique folio and no receipt yet.
export function decideReceiptAuto(principal: Record<string, unknown>, rootId: string, nowMs: number): ReceiptAutoDecision {
  if (clean(principal.rootId) !== rootId) return { action: "SKIP", reason: "OTHER_ROOT" };
  if (principal.deleted === true || principal.isDeleted === true || principal.deletedAt != null) return { action: "SKIP", reason: "DELETED" };
  if (principal.iqExecutionHeld === true) return { action: "SKIP", reason: "HELD" };
  if (clean(principal.iqGenerationStatus).toUpperCase() !== "IQ_GENERADA") return { action: "SKIP", reason: "NOT_PROCESSED_BY_IQ" };
  if (!receiptAutoFolio(principal)) return { action: "SKIP", reason: "NO_UNIQUE_FOLIO" };
  if (clean(principal.iqReceiptStatus).toUpperCase() === "READY" || clean(principal.iqReceiptUploadId)) return { action: "SKIP", reason: "HAS_RECEIPT" };
  const auto = clean(principal.iqReceiptAutoStatus).toUpperCase();
  if (["HAS_RECEIPT", "EXPIRED", "REVIEW"].includes(auto)) return { action: "SKIP", reason: auto };
  // No generation time means we cannot tell it is recent: never check it, never expire it.
  const since = receiptAutoMillis(principal.iqGenerationUpdatedAt);
  if (since <= 0) return { action: "SKIP", reason: "NO_GENERATION_TIME" };
  if (nowMs - since > RECEIPT_AUTO_WINDOW_MS) {
    // Only a dispersion this job actually tried (WAITING) is reported as pending; history is left alone.
    return auto === "WAITING" ? { action: "EXPIRED" } : { action: "SKIP", reason: "OUTSIDE_WINDOW" };
  }
  if (receiptAutoMillis(principal.iqReceiptAutoNextCheckAt) > nowMs) return { action: "SKIP", reason: "WAITING_NEXT_CHECK" };
  return { action: "CHECK" };
}

// Dispersions recovered from IQ keep their original date, so most are older than the window above and were never
// searched. They are read in their own pass: in batches, once a day while IQ has nothing, and a limited number of times.
export const RECEIPT_BACKLOG_PAGE_SIZE = 200;
export const RECEIPT_BACKLOG_PER_RUN = 8;
export const RECEIPT_BACKLOG_RECHECK_MS = 24 * 60 * 60 * 1000;
export const RECEIPT_BACKLOG_MAX_ATTEMPTS = 5;
/** Kept under the safety runtime's volume breaker (20 admissions in 10 minutes), which also counts the recent ones. */
export const RECEIPT_BACKLOG_ADMISSION_CEILING = 18;

export function decideReceiptBacklog(principal: Record<string, unknown>, rootId: string, nowMs: number): ReceiptAutoDecision {
  const since = receiptAutoMillis(principal.iqGenerationUpdatedAt);
  if (since <= 0) return { action: "SKIP", reason: "NO_GENERATION_TIME" };
  if (nowMs - since <= RECEIPT_AUTO_WINDOW_MS) return { action: "SKIP", reason: "INSIDE_RECENT_WINDOW" };
  // The same conditions as a recent one, apart from its age.
  return decideReceiptAuto({ ...principal, iqGenerationUpdatedAt: nowMs }, rootId, nowMs);
}
