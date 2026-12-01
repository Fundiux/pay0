import { withInheritedAuthority } from "../users/inheritedAuthority";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { FieldValue } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { assertAuthorized } from "../../utils/authGuard";
import { db, getActivityAdminId, getRootId } from "../sharedCallables/helpers";
import { applyPaymentApplicationBatchAtomic, type PaymentApplicationActor } from "./service";
import { automaticPaymentActorUid, automaticPaymentSourceDigest, isAutomaticIqImportedPago, isAutomaticPaymentReady } from "./automaticDomain";
import { decideAutomaticPaymentFromStore } from "./automaticCandidates";
import { isIqDailySyncImport, isLegacyIqHistoricalImport, shouldSuppressLegacyIqHistoricalImport } from "../iq/historicalImportGuard";
import { syncUnmatchedReview } from "./unmatchedPaymentReview";
import { verifyIqImportedApplication } from "./iqLiveCheck";
import { IQ_PAYMENT_APPLICATION_SECRETS } from "./iqExecution";

const clean = (value: unknown) => String(value ?? "").trim();
const permanent = new Set(["permission-denied", "unauthenticated", "not-found", "failed-precondition", "invalid-argument", "already-exists"]);

async function recordDecision(pagoId: string, sourceDigest: string, patch: Record<string, unknown>) {
  const ref = db.doc(`pagos/${pagoId}`);
  await db.runTransaction(async tx => {
    const snapshot = await tx.get(ref), data = snapshot.data();
    if (!data || automaticPaymentSourceDigest(data) !== sourceDigest) return;
    const current = data.automaticApplication || {};
    if (current.sourceDigest === sourceDigest && current.status === patch.status && current.reason === patch.reason) return;
    tx.update(ref, { automaticApplication: { ...patch, sourceDigest, updatedAt: FieldValue.serverTimestamp() } });
  });
}

/** Uses the financial application transaction; this service never calls IQ. */
export async function applyAutomaticPayment(pagoId: string, options: { retryReview?: boolean } = {}) {
  const ref = db.doc(`pagos/${pagoId}`), snapshot = await ref.get(), pago = snapshot.data();
  if (!pago || !isAutomaticPaymentReady(pago)) return { status: "WAITING" };
  const sourceDigest = automaticPaymentSourceDigest(pago);
  if (!options.retryReview && pago.automaticApplication?.sourceDigest === sourceDigest && pago.automaticApplication?.status === "REQUIRES_REVIEW") return { status: "REQUIRES_REVIEW" };
  try {
    // A deposit recovered from IQ already exists there as a conciliated deposit: it has no PAY0 receipt to wait for.
    if (!isIqDailySyncImport(pago)) {
      const receipts = await db.collection("uploads").where("pagoId", "==", pagoId).where("documentType", "==", "COMPROBANTE_PAGO").where("active", "==", true).limit(10).get();
      if (!receipts.docs.some(doc => doc.get("rootId") === pago.rootId && doc.get("status") === "READY" && doc.get("storagePath"))) return { status: "WAITING", reason: "RECEIPT_NOT_READY" };
    }
    const uid = automaticPaymentActorUid(pago), user = await withInheritedAuthority((await db.doc(`users/${uid}`).get()).data(), uid);
    if (!user) throw new HttpsError("permission-denied", "Usuario de origen no disponible.");
    const role = assertAuthorized({ uid }, user, { allowedRoles: ["superadmin", "admin", "operador"], requiredModule: "pagos", requiredAction: ["create", "conciliate"] }) as PaymentApplicationActor["role"];
    if (await getRootId(uid) !== pago.rootId) throw new HttpsError("permission-denied", "Usuario fuera del root del pago.");
    const actor: PaymentApplicationActor = { uid, rootId: pago.rootId, role,
      adminId: getActivityAdminId(user, uid, pago.rootId), displayName: clean(user.name || user.displayName), username: clean(user.username) };
    const decision = await decideAutomaticPaymentFromStore(pagoId, pago, pago.rootId, query => query.get());
    if (!decision.batch) {
      await recordDecision(pagoId, sourceDigest, { status: decision.status, reason: decision.reason, matchedCount: decision.matchedCount });
      // The list and alert are informative; a failure there must never break the automatic application.
      await syncUnmatchedReview(pagoId, decision.reason).catch(error => console.error("UNMATCHED_REVIEW_SYNC_FAILED", pagoId, String((error as Error)?.message || error).slice(0, 200)));
      return { status: decision.status, reason: decision.reason };
    }
    // A deposit recovered from IQ is applied in PAY0 only while IQ itself still shows it, and every invoice, open for the amount.
    if (isIqDailySyncImport(pago)) {
      const live = await verifyIqImportedApplication({ pago, actor, batch: decision.batch });
      if (!live.ok) {
        await recordDecision(pagoId, sourceDigest, { status: "REQUIRES_REVIEW", reason: live.reason, matchedCount: decision.matchedCount });
        await syncUnmatchedReview(pagoId, live.reason).catch(error => console.error("UNMATCHED_REVIEW_SYNC_FAILED", pagoId, String((error as Error)?.message || error).slice(0, 200)));
        return { status: "REQUIRES_REVIEW", reason: live.reason };
      }
    }
    const result = await applyPaymentApplicationBatchAtomic({ actor, batch: decision.batch, automaticSourceDigest: sourceDigest });
    // The canonical transaction records the result together with the balances.
    return { status: "APPLIED", reservationId: result.reservationId, reused: result.reused };
  } catch (error) {
    const code = String((error as { code?: unknown })?.code || "");
    if (!permanent.has(code)) throw error;
    await recordDecision(pagoId, sourceDigest, { status: "REQUIRES_REVIEW", reason: `APPLICATION_${code.toUpperCase().replace(/-/g, "_")}` });
    return { status: "REQUIRES_REVIEW" };
  }
}

export const applyPaymentAutomaticallyOnReconciliation = onDocumentWritten(
  { document: "pagos/{pagoId}", secrets: IQ_PAYMENT_APPLICATION_SECRETS, region: "us-central1", retry: true, timeoutSeconds: 120, memory: "256MiB", maxInstances: 2 },
  async event => {
    const before = event.data?.before.data() || {}, after = event.data?.after.data() || {};
    if (shouldSuppressLegacyIqHistoricalImport(before, after)) return;
    if (!event.data?.after.exists || !isAutomaticPaymentReady(after) || automaticPaymentSourceDigest(before) === automaticPaymentSourceDigest(after)) return;
    // Transient delivery failures recover for a bounded period; old events must
    // not create indefinite billing or replay historical financial operations.
    const created = Date.parse(event.time);
    if (!Number.isFinite(created) || Date.now() - created > 20 * 60_000) return;
    await applyAutomaticPayment(event.params.pagoId);
  },
);

export const applyPaymentAutomaticallyOnReceipt = onDocumentWritten(
  { document: "uploads/{uploadId}", secrets: IQ_PAYMENT_APPLICATION_SECRETS, region: "us-central1", retry: true, timeoutSeconds: 120, memory: "256MiB", maxInstances: 2 },
  async event => {
    const before = event.data?.before.data() || {}, after = event.data?.after.data() || {};
    if (!event.data?.after.exists || after.documentType !== "COMPROBANTE_PAGO" || after.status !== "READY" || after.active !== true || !clean(after.pagoId)) return;
    if (before.status === after.status && before.active === after.active && before.sha256 === after.sha256) return;
    const created = Date.parse(event.time);
    if (!Number.isFinite(created) || Date.now() - created > 20 * 60_000) return;
    const pago = (await db.doc(`pagos/${after.pagoId}`).get()).data();
    if (!pago || isLegacyIqHistoricalImport(pago) || pago.rootId !== after.rootId) return;
    await applyAutomaticPayment(after.pagoId, { retryReview: true });
  },
);

export const applyPaymentsAutomaticallyOnInvoice = onDocumentWritten(
  { document: "solicitudes/{solicitudId}", secrets: IQ_PAYMENT_APPLICATION_SECRETS, region: "us-central1", retry: true, timeoutSeconds: 120, memory: "256MiB", maxInstances: 2 },
  async event => {
    const before = event.data?.before.data() || {}, after = event.data?.after.data() || {};
    if (shouldSuppressLegacyIqHistoricalImport(before, after)) return;
    if (!event.data?.after.exists || !clean(after.rootId) || !clean(after.clienteId) || !clean(after.facturaUuid || after.uuidCfdi)) return;
    if (!["facturaUuid", "uuidCfdi", "facturaSerie", "facturaFolio", "facturamaEnvironment", "facturamaAutoDraftStatus", "facturaMetadataSource", "facturaUuidSandbox"].some(key => before[key] !== after[key])) return;
    const created = Date.parse(event.time);
    if (!Number.isFinite(created) || Date.now() - created > 20 * 60_000) return;
    const payments = await db.collection("pagos").where("rootId", "==", after.rootId).where("clienteId", "==", after.clienteId).where("automaticApplicationEligible", "==", true).limit(101).get();
    if (payments.size > 100) return;
    const imported = await db.collection("pagos").where("rootId", "==", after.rootId).where("clienteId", "==", after.clienteId).where("source", "==", "IQ_IMPORT").limit(101).get();
    const all = new Map([...payments.docs, ...(imported.size > 100 ? [] : imported.docs)].map(doc => [doc.id, doc]));
    for (const payment of all.values()) if (isAutomaticPaymentReady(payment.data())) await applyAutomaticPayment(payment.id, { retryReview: true });
  },
);

export const REVIEW_REEVALUATION_LIMIT = 300;

/** Re-decides pagos left in review so rule changes and late invoices reach them without a manual button. */
export async function reevaluatePaymentsInReview(limit = REVIEW_REEVALUATION_LIMIT) {
  const pending = await db.collection("pagos").where("automaticApplicationEligible", "==", true)
    .where("automaticApplication.status", "==", "REQUIRES_REVIEW").limit(limit).get();
  // Recent deposits recovered from IQ never carry the eligibility flag and may never have been decided: sweep them too.
  const imported = await db.collection("pagos").where("source", "==", "IQ_IMPORT").where("status", "in", ["CONCILIADO", "APLICADO_PARCIAL"]).limit(limit).get();
  const seen = new Set(pending.docs.map(doc => doc.id));
  const docs = [...pending.docs, ...imported.docs.filter(doc => !seen.has(doc.id) && isAutomaticIqImportedPago(doc.data()) && doc.get("automaticApplication.status") !== "APPLIED")];
  const totals = { reviewed: 0, applied: 0, review: 0, skipped: 0, failed: 0, truncated: pending.size >= limit || imported.size >= limit };
  for (const doc of docs) {
    const pago = doc.data();
    if (isLegacyIqHistoricalImport(pago) || !isAutomaticPaymentReady(pago)) { totals.skipped++; continue; }
    totals.reviewed++;
    try {
      const result = await applyAutomaticPayment(doc.id, { retryReview: true });
      if (result.status === "APPLIED") totals.applied++; else totals.review++;
    } catch (error) {
      // One pago must not stop the rest; the next run retries it.
      totals.failed++;
      console.error("REVIEW_REEVALUATION_FAILED", doc.id, String((error as Error)?.message || error).slice(0, 200));
    }
  }
  console.log("REVIEW_REEVALUATION_DONE", JSON.stringify(totals));
  return totals;
}

export const reevaluatePaymentsInReviewDaily = onSchedule(
  { schedule: "10 * * * *", secrets: IQ_PAYMENT_APPLICATION_SECRETS, timeZone: "America/Mexico_City", region: "us-central1", timeoutSeconds: 540, memory: "512MiB", retryCount: 0, maxInstances: 1 },
  () => reevaluatePaymentsInReview().then(() => undefined),
);
