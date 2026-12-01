import * as admin from "firebase-admin";
import { HttpsError } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { logActivity } from "../../utils/logActivity";
import { SafetyRuntime } from "../automationSafety/runtime";
import { loadEnabledIqAutomationRoots } from "../iq/automationRuntime";
import { evaluateIqOperatingWindow } from "../iq/operatingCalendar";
import { IQ_CREDENTIALS_KEY, buildDispersionSchedulerAuth } from "../iq/dispersionCreationCallables";
import { importIqDispersionReceiptCore } from "./iqReceiptImport";
import { isIqDailySyncImport } from "../iq/historicalImportGuard";
import {
  RECEIPT_AUTO_EXPIRE_PER_RUN, RECEIPT_AUTO_MAX_PER_ROOT, RECEIPT_AUTO_PAGE_SIZE, RECEIPT_AUTO_RECHECK_MS, RECEIPT_AUTO_WINDOW_MS,
  RECEIPT_BACKLOG_ADMISSION_CEILING, RECEIPT_BACKLOG_MAX_ATTEMPTS, RECEIPT_BACKLOG_PAGE_SIZE, RECEIPT_BACKLOG_PER_RUN, RECEIPT_BACKLOG_RECHECK_MS,
  decideReceiptAuto, decideReceiptBacklog, receiptAutoFolio,
} from "./iqReceiptAutoDomain";

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;

function clean(value: unknown): string {
  return String(value ?? "").trim();
}

const ITEM_SPACING_MS = 1_100;

type ItemResult = "IMPORTED" | "ALREADY_ATTACHED" | "NOT_AVAILABLE" | "EXPIRED" | "REVIEW" | "RETRY" | "STOP" | "SKIPPED";

// Maps the shared import's HttpsErrors onto the safety runtime's failure classes:
// a network problem is retryable, every other refusal needs a person.
function toSafetyError(error: unknown): Error {
  if (error instanceof HttpsError && error.code === "unavailable") return new Error("IQ_RECEIPT_NETWORK_TIMEOUT");
  if (error instanceof HttpsError) return new Error("IQ_RECEIPT_NEEDS_REVIEW");
  return error instanceof Error ? error : new Error("IQ_RECEIPT_FAILED");
}

/** The owner of a recovered dispersion (an admin or the superadmin of the root) acts for it: it has no creator user. */
async function buildRecoveredReceiptAuth(rootId: string, principal: Record<string, unknown>) {
  const uid = clean(principal.adminId);
  if (!uid) return null;
  const snap = await db.doc(`users/${uid}`).get();
  const user = (snap.data() || {}) as Record<string, unknown>;
  const role = clean(user.role).toLowerCase();
  if (!snap.exists || clean(user.rootId || uid) !== rootId || user.active === false || user.isActive === false || user.isDeleted === true || !["admin", "superadmin"].includes(role)) return null;
  return { uid, role, rootId, username: clean(user.username || user.displayName || user.name) || uid };
}

export async function processDispersionReceipt(rootId: string, dispersionId: string, principal: Record<string, unknown>, nowMs: number, options: { backlog?: boolean } = {}): Promise<ItemResult> {
  const ref = db.doc(`clientDispersions/${dispersionId}`);
  const folio = receiptAutoFolio(principal);
  const auth = isIqDailySyncImport(principal)
    ? await buildRecoveredReceiptAuth(rootId, principal).catch(() => null)
    : await buildDispersionSchedulerAuth(principal, rootId).catch(() => null);
  if (!auth) {
    await ref.set({ iqReceiptAutoStatus: "REVIEW", iqReceiptAutoError: "NO_AUTHORIZED_ACTOR", iqReceiptAutoCheckedAt: FieldValue.serverTimestamp() }, { merge: true });
    return "REVIEW";
  }
  const slot = Math.floor(nowMs / RECEIPT_AUTO_RECHECK_MS);
  const run = await new SafetyRuntime(db).run({
    rootId, process: "DISPERSION_RECEIPT", partition: "IQ", operationType: "DISPERSION_RECEIPT_IMPORT",
    operationId: dispersionId, idempotencyKey: `${dispersionId}:${folio}:${slot}`,
    origin: "AUTOMATIC", technicalOrigin: "SCHEDULER", externalTarget: "IQ",
    ...(options.backlog ? { admissionCeiling: RECEIPT_BACKLOG_ADMISSION_CEILING } : {}),
  }, async () => {
    try {
      return await importIqDispersionReceiptCore({ auth, dispersionId, source: "AUTOMATIC" });
    } catch (error) {
      throw toSafetyError(error);
    }
  });
  if (!run.admitted && run.reason === "WINDOW_BUDGET") return "STOP";
  if (!run.admitted) return run.reason === "KILL_SWITCH" ? "STOP" : run.reason === "QUARANTINED" || run.reason === "OUTCOME_UNKNOWN" ? "REVIEW" : "RETRY";
  const outcome = (run as { value?: { status: string } }).value;
  if (!outcome) {
    if (run.reason === "RETRY_WAIT") return "RETRY";
    await ref.set({ iqReceiptAutoStatus: "REVIEW", iqReceiptAutoError: "IMPORT_FAILED", iqReceiptAutoCheckedAt: FieldValue.serverTimestamp() }, { merge: true });
    return "REVIEW";
  }
  if (outcome.status === "NOT_AVAILABLE") {
    await ref.set({
      iqReceiptAutoStatus: "WAITING", iqReceiptAutoError: null, iqReceiptAutoCheckedAt: FieldValue.serverTimestamp(),
      iqReceiptAutoNextCheckAt: new Date(nowMs + RECEIPT_AUTO_RECHECK_MS), iqReceiptAutoAttempts: FieldValue.increment(1),
    }, { merge: true });
    return "NOT_AVAILABLE";
  }
  // IMPORTED sets the READY fields itself; a receipt that already existed only needs the marker.
  if (outcome.status === "ALREADY_ATTACHED") await ref.set({ iqReceiptAutoStatus: "HAS_RECEIPT" }, { merge: true });
  return outcome.status === "IMPORTED" ? "IMPORTED" : "ALREADY_ATTACHED";
}

async function giveUp(rootId: string, dispersionId: string, principal: Record<string, unknown>) {
  await db.doc(`clientDispersions/${dispersionId}`).set({
    iqReceiptAutoStatus: "EXPIRED", iqReceiptStatus: "PENDING_NOT_FOUND",
    iqReceiptAutoGaveUpAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  await logActivity({
    event: "IQ_COMPROBANTE_DISPERSION_PENDIENTE", rootId, actorUid: "SYSTEM", actorRole: "system",
    referenceId: dispersionId, referenceFolio: clean(principal.folio || principal.sequenceDisplay) || null, referenceType: "dispersion",
    description: `IQ no entrego el comprobante de la dispersion en la ventana de busqueda; queda pendiente. FOLIO IQ: ${receiptAutoFolio(principal)}.`,
  }).catch(() => undefined);
}

export async function runIqDispersionReceiptScan(rootId: string, nowMs = Date.now(), options: { recoveredOnly?: boolean } = {}) {
  const configRef = db.collection("iqIntegrationConfigs").doc(rootId);
  const configSnap = await configRef.get();
  const runtime = (configSnap.data()?.automationRuntime?.dispersionReceipt || {}) as Record<string, unknown>;
  const storedCursorId = clean(runtime.scanCursorId);
  const cursorSnap = storedCursorId ? await db.doc(`clientDispersions/${storedCursorId}`).get() : null;
  // Only dispersions generated inside the search window are ever read, oldest first.
  const cutoff = admin.firestore.Timestamp.fromMillis(nowMs - RECEIPT_AUTO_WINDOW_MS);
  const base = db.collection("clientDispersions").where("rootId", "==", rootId).where("iqGenerationStatus", "==", "IQ_GENERADA")
    .where("iqGenerationUpdatedAt", ">=", cutoff).orderBy("iqGenerationUpdatedAt").limit(RECEIPT_AUTO_PAGE_SIZE);
  let snap = cursorSnap?.exists && clean(cursorSnap.data()?.rootId) === rootId ? await base.startAfter(cursorSnap).get() : await base.get();
  // Cursor stale or end reached: restart from the first page in the same run.
  if (snap.empty && storedCursorId) snap = await base.get();

  const counts: Record<string, number> = {};
  // Report as pending only what this job tried and IQ never delivered; untouched history is never read here.
  const stale = await db.collection("clientDispersions").where("rootId", "==", rootId).where("iqReceiptAutoStatus", "==", "WAITING")
    .where("iqGenerationUpdatedAt", "<", cutoff).limit(RECEIPT_AUTO_EXPIRE_PER_RUN).get();
  for (const doc of stale.docs) {
    // Recovered ones have their own attempts limit; their age says nothing about the search.
    if (isIqDailySyncImport(doc.data()) || decideReceiptAuto(doc.data(), rootId, nowMs).action !== "EXPIRED") continue;
    await giveUp(rootId, doc.id, doc.data());
    counts.EXPIRED = (counts.EXPIRED || 0) + 1;
  }
  let handled = 0, handledOwn = 0, handledRecovered = 0, holdCursor = false, stopped = false;
  for (const doc of snap.docs) {
    const principal = doc.data();
    if (decideReceiptAuto(principal, rootId, nowMs).action !== "CHECK") continue;
    const recovered = isIqDailySyncImport(principal);
    // Outside IQ's operating window only recovered dispersions are read; PAY0's own wait for the window.
    if (options.recoveredOnly && !recovered) continue;
    // Separate quotas so recovered history never takes the slots of PAY0's own dispersions.
    if ((recovered ? handledRecovered : handledOwn) >= RECEIPT_AUTO_MAX_PER_ROOT) { holdCursor = true; continue; }
    // The safety runtime admits one IQ operation per second; wait instead of deferring the rest of the page.
    if (handled > 0) await new Promise((resolve) => setTimeout(resolve, ITEM_SPACING_MS));
    handled += 1;
    if (recovered) handledRecovered += 1; else handledOwn += 1;
    let result: ItemResult;
    try {
      result = await processDispersionReceipt(rootId, doc.id, principal, nowMs);
    } catch (error) {
      console.error("IQ_DISPERSION_RECEIPT_ITEM_ERROR", { rootId, dispersionId: doc.id, message: error instanceof Error ? error.message.slice(0, 160) : "UNKNOWN" });
      result = "RETRY";
    }
    counts[result] = (counts[result] || 0) + 1;
    if (result === "STOP") { stopped = true; holdCursor = true; break; }
    // A network failure keeps the cursor so the same page is read again next run.
    if (result === "RETRY") holdCursor = true;
  }

  const lastDoc = snap.docs[snap.docs.length - 1];
  const reachedEnd = snap.docs.length < RECEIPT_AUTO_PAGE_SIZE && !holdCursor;
  if (!holdCursor) {
    await configRef.set({
      automationRuntime: { dispersionReceipt: {
        scanCursorId: reachedEnd ? null : lastDoc?.id ?? null, scanPageSize: RECEIPT_AUTO_PAGE_SIZE,
        lastScanCount: snap.docs.length, lastHandledCount: handled, scanCursorUpdatedAt: FieldValue.serverTimestamp(),
      } },
    }, { merge: true });
  }
  return { scanned: snap.docs.length, handled, counts, stopped, cursorHeld: holdCursor };
}

/** One batch of the recovered dispersions older than the recent window. Resumes from its saved position and starts over at the end. */
export async function runIqReceiptBacklogScan(rootId: string, nowMs = Date.now()) {
  const configRef = db.collection("iqIntegrationConfigs").doc(rootId);
  const runtime = ((await configRef.get()).data()?.automationRuntime?.receiptBacklog || {}) as Record<string, unknown>;
  const cursorId = clean(runtime.cursorId);
  let query = db.collection("clientDispersions").where("rootId", "==", rootId).where("source", "==", "IQ_IMPORT")
    .orderBy(admin.firestore.FieldPath.documentId()).limit(RECEIPT_BACKLOG_PAGE_SIZE);
  if (cursorId) query = query.startAfter(cursorId);
  const snap = await query.get();
  const counts: Record<string, number> = {};
  let handled = 0, resumeAfter = cursorId, finishedPage = true;
  for (const doc of snap.docs) {
    const principal = doc.data();
    if (!isIqDailySyncImport(principal) || decideReceiptBacklog(principal, rootId, nowMs).action !== "CHECK") { resumeAfter = doc.id; continue; }
    if (handled >= RECEIPT_BACKLOG_PER_RUN) { finishedPage = false; break; }
    if (handled > 0) await new Promise((resolve) => setTimeout(resolve, ITEM_SPACING_MS));
    handled += 1;
    let result: ItemResult;
    try {
      result = await processDispersionReceipt(rootId, doc.id, principal, nowMs, { backlog: true });
    } catch (error) {
      console.error("IQ_DISPERSION_RECEIPT_ITEM_ERROR", { rootId, dispersionId: doc.id, message: error instanceof Error ? error.message.slice(0, 160) : "UNKNOWN" });
      result = "RETRY";
    }
    counts[result] = (counts[result] || 0) + 1;
    // Out of turns or a network failure: this one is read again next run.
    if (result === "STOP" || result === "RETRY") { finishedPage = false; break; }
    resumeAfter = doc.id;
    if (result === "NOT_AVAILABLE") {
      const attempts = Number(principal.iqReceiptAutoAttempts || 0) + 1;
      if (attempts >= RECEIPT_BACKLOG_MAX_ATTEMPTS) { await giveUp(rootId, doc.id, principal); counts.EXPIRED = (counts.EXPIRED || 0) + 1; }
      else await doc.ref.set({ iqReceiptAutoNextCheckAt: new Date(nowMs + RECEIPT_BACKLOG_RECHECK_MS) }, { merge: true });
    }
  }
  const reachedEnd = finishedPage && snap.docs.length < RECEIPT_BACKLOG_PAGE_SIZE;
  await configRef.set({ automationRuntime: { receiptBacklog: { cursorId: reachedEnd ? null : resumeAfter || null, lastHandledCount: handled, updatedAt: FieldValue.serverTimestamp() } } }, { merge: true });
  console.log("IQ_DISPERSION_RECEIPT_BACKLOG_SUMMARY", JSON.stringify({ read: snap.docs.length, handled, counts, reachedEnd }));
  return { read: snap.docs.length, handled, counts, reachedEnd };
}

export const processIqDispersionReceipts = onSchedule(
  {
    schedule: "every 5 minutes",
    region: "us-central1",
    timeZone: "America/Mexico_City",
    timeoutSeconds: 540,
    memory: "512MiB",
    maxInstances: 1,
    concurrency: 1,
    secrets: [IQ_CREDENTIALS_KEY],
  },
  async () => {
    // IQ master switch + "dispersiones" flow + operating window + interval claim.
    const enabledRoots = await loadEnabledIqAutomationRoots({ process: "dispersionReceipt", purpose: "RECONCILIATION", respectWindow: false });
    for (const [rootId, rootConfig] of enabledRoots) {
      const inWindow = evaluateIqOperatingWindow(rootConfig, new Date(), "RECONCILIATION").allowed;
      const result = await runIqDispersionReceiptScan(rootId, Date.now(), { recoveredOnly: !inWindow });
      // Recovered history is read at any hour, after the recent ones.
      if (!result.stopped) await runIqReceiptBacklogScan(rootId).catch((error) => console.error("IQ_DISPERSION_RECEIPT_BACKLOG_FAILED", { rootId, message: error instanceof Error ? error.message.slice(0, 160) : "UNKNOWN" }));
      await db.collection("iqQueueRuns").doc(`dispersion-receipt-${rootId}-${Date.now()}`).set({
        type: "DISPERSION_RECEIPT_IMPORT", rootId, ...result, createdAt: FieldValue.serverTimestamp(),
      }).catch(() => undefined);
    }
  },
);
