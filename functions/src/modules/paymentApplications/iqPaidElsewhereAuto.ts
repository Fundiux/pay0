import { FieldValue } from "firebase-admin/firestore";
import { toIqAuthContext } from "../iq/iqHttpAuth";
import { db } from "../sharedCallables/helpers";
import { logActivity } from "../../utils/logActivity";
import { iqSession } from "./complementProviders";
import {
  evaluatePaidElsewhere, IQ_PAID_OTHER_DEPOSIT, isDeadIqInvoice, selectActiveIqInvoice, selectPayingIqApplication,
} from "./iqPaidElsewhere";

type Json = Record<string, any>;
const clean = (value: unknown) => String(value ?? "").trim();
const RECHECK_MS = 20 * 60 * 60 * 1000;

export type PaidElsewhereResult =
  | { state: "MARKED" | "WOULD_MARK"; applicationId: string; iqApplicationId: string; iqPaidDepositId: string; iqFolioFix?: { from: string; to: string } }
  | { state: "SKIPPED" | "NOT_OK"; reason: string };

/** Applications PAY0 booked while IQ is not (yet) known to hold them: the only ones this ever looks at. */
export function isPaidElsewhereCandidate(app: Json | undefined): boolean {
  return Boolean(app?.rootId) && app!.status === "APLICADA" && app!.invoiceType === "PPD" && app!.iqApplicationStatus === "PREVALIDATED" &&
    app!.iqActionExecuted !== true && Boolean(clean(app!.iqPlanId)) && Boolean(clean(app!.iqExecutionAttemptId));
}

/**
 * Reads IQ (read-only) and, when it proves the invoice was settled with another deposit, marks the application. A rejected or
 * cancelled stored invoice is replaced by the live one with the same folio, client, company and amount, when exactly one exists.
 * Same IQ gates and window as the complement lookup (iqSession "LOOKUP"). With write=false nothing is written anywhere.
 */
export async function reconcilePaidInIqOtherDeposit(applicationId: string, options: { write: boolean; now?: Date; force?: boolean }): Promise<PaidElsewhereResult> {
  const now = options.now || new Date();
  const appRef = db.doc(`pagoAplicaciones/${applicationId}`), markRef = db.doc(`iqPaidElsewhereChecks/${applicationId}`);
  const app = (await appRef.get()).data();
  if (!isPaidElsewhereCandidate(app)) return { state: "SKIPPED", reason: "NOT_A_CANDIDATE" };
  const rootId = clean(app!.rootId);
  const lastChecked = (await markRef.get()).get("lastCheckedAt")?.toMillis?.() || 0;
  if (!options.force && now.getTime() - lastChecked < RECHECK_MS) return { state: "SKIPPED", reason: "CHECKED_RECENTLY" };
  const remember = async (state: string, reason: string) => {
    if (options.write) await markRef.set({ rootId, applicationId, lastCheckedAt: FieldValue.serverTimestamp(), lastResult: state, reason }, { merge: true });
  };
  const fail = async (reason: string): Promise<PaidElsewhereResult> => { await remember("NOT_OK", reason); return { state: "NOT_OK", reason }; };
  try {
    const [solicitudSnap, pagoSnap, planSnap, attemptSnap] = await Promise.all([
      db.doc(`solicitudes/${clean(app!.solicitudId)}`).get(), db.doc(`pagos/${clean(app!.pagoId)}`).get(),
      db.doc(`pagoApplicationIqPlans/${clean(app!.iqPlanId)}`).get(), db.doc(`pagoApplicationIqAttempts/${clean(app!.iqExecutionAttemptId)}`).get(),
    ]);
    const solicitud = solicitudSnap.data(), pago = pagoSnap.data(), plan = planSnap.data(), attempt = attemptSnap.data();
    if (!solicitud || !pago || !plan || !attempt || solicitud.rootId !== rootId || pago.rootId !== rootId || plan.rootId !== rootId || attempt.rootId !== rootId ||
        plan.pagoId !== app!.pagoId || attempt.planId !== app!.iqPlanId) return await fail("LOCAL_CONTEXT_INCOMPLETE");
    const ownDepositId = clean(pago.iqDepositId || pago.iqDepositFolio || pago.originalIqEntityId || plan.plan?.pagoIqFolio || plan.pagoIqFolio);
    const storedInvoiceId = clean(solicitud.iqId || solicitud.iqFolio);
    if (!/^\d+$/.test(ownDepositId) || !/^\d+$/.test(storedInvoiceId)) return await fail("MISSING_IQ_FOLIO");

    const session = await iqSession({
      rootId, provider: "IQ", profileId: clean(plan.iqExecutionProfileId), depositId: ownDepositId, actorUid: clean(attempt.createdBy), clientId: clean(solicitud.clienteId),
    }, "LOOKUP");
    const { apiOrigin, bearerToken } = toIqAuthContext(session);
    const get = async (path: string, query: Record<string, string>): Promise<Json[]> => {
      const url = new URL(path, apiOrigin);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 30_000);
      try {
        const response = await fetch(url, { method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${bearerToken}` }, signal: controller.signal });
        if (!response.ok) throw new Error(`IQ_HTTP_${response.status}`);
        const body = await response.json();
        return Array.isArray(body) ? body : [];
      } finally { clearTimeout(timer); }
    };
    const invoiceById = async (id: string) => (await get("/invoices", { limit: "5", "filter[id]": id })).find(row => clean(row?.id) === id);

    let invoiceId = storedInvoiceId, invoice = await invoiceById(invoiceId), iqFolioFix: { from: string; to: string } | undefined;
    if (isDeadIqInvoice(invoice)) {
      const folio = clean(solicitud.facturaFolio);
      if (!invoice || !folio) return await fail("STORED_INVOICE_NOT_FOUND_IN_IQ");
      const replacement = selectActiveIqInvoice(await get("/invoices", { limit: "50", "filter[folio]": folio }), {
        folio, serie: clean(solicitud.facturaSerie), client: clean(invoice.client), company: clean(invoice.company), amount: Number(invoice.sum), excludeId: invoiceId,
      });
      if (replacement.kind !== "ONE") return await fail(replacement.kind === "NONE" ? "NO_ACTIVE_INVOICE_FOR_FOLIO" : "ACTIVE_INVOICE_AMBIGUOUS");
      iqFolioFix = { from: invoiceId, to: replacement.id };
      invoiceId = replacement.id;
      invoice = await invoiceById(invoiceId);
    }

    const amount = Number(app!.montoAplicado);
    const paying = selectPayingIqApplication(await get("/payment_applications", { limit: "100", "filter[invoice_id]": invoiceId }), { invoiceId, amount });
    const payingDepositId = paying.kind === "ONE" ? paying.depositId : "";
    const deposit = payingDepositId ? (await get("/deposits", { limit: "5", "filter[id]": payingDepositId })).find(row => clean(row?.id) === payingDepositId) : undefined;
    const verdict = evaluatePaidElsewhere({ invoice, deposit, paying, amount, ownDepositId });
    if (!verdict.ok) return await fail(verdict.reason);
    if (!options.write) return { state: "WOULD_MARK", applicationId, iqApplicationId: verdict.applicationId, iqPaidDepositId: verdict.depositId, iqFolioFix };

    // Nothing changed locally while IQ was being read, and the IQ application is not already carried by another PAY0 application.
    const carried = await db.collection("pagoAplicaciones").where("iqApplicationId", "==", verdict.applicationId).limit(1).get();
    if (!carried.empty) return await fail("IQ_APPLICATION_ALREADY_LINKED");
    const written = await db.runTransaction(async tx => {
      const [freshApp, freshSolicitud] = await Promise.all([tx.get(appRef), tx.get(db.doc(`solicitudes/${clean(app!.solicitudId)}`))]);
      if (!isPaidElsewhereCandidate(freshApp.data())) return false;
      if (iqFolioFix) {
        const current = freshSolicitud.data() || {};
        if (clean(current.iqFolio) !== iqFolioFix.from && clean(current.iqId) !== iqFolioFix.from) return false;
        tx.update(freshSolicitud.ref, {
          ...(clean(current.iqFolio) === iqFolioFix.from ? { iqFolio: iqFolioFix.to } : {}),
          ...(clean(current.iqId) === iqFolioFix.from ? { iqId: iqFolioFix.to } : {}), updatedAt: FieldValue.serverTimestamp(),
        });
      }
      tx.update(appRef, {
        iqApplicationStatus: IQ_PAID_OTHER_DEPOSIT, iqApplicationId: verdict.applicationId, iqPaidDepositId: verdict.depositId,
        iqPaidOwnDepositId: ownDepositId, iqPaidVerifiedAt: FieldValue.serverTimestamp(), iqPaidVerifiedBy: "SYSTEM", updatedAt: FieldValue.serverTimestamp(),
      });
      return true;
    });
    if (!written) return await fail("LOCAL_STATE_CHANGED");
    await logActivity({
      event: "APLICACION_PAGADA_EN_IQ_OTRO_DEPOSITO", rootId, actorUid: "SYSTEM", actorRole: "system",
      referenceId: applicationId, referenceType: "pagoAplicacion", referenceFolio: clean(app!.folio),
      relatedEntityId: clean(app!.solicitudId), relatedEntityType: "solicitud",
      description: `La aplicación ${clean(app!.folio)} ya estaba pagada en IQ con otro depósito; se registró la aplicación de IQ${iqFolioFix ? " y se corrigió el folio IQ de la factura" : ""}.`,
    } as any);
    await remember("MARKED", "OK");
    return { state: "MARKED", applicationId, iqApplicationId: verdict.applicationId, iqPaidDepositId: verdict.depositId, iqFolioFix };
  } catch (error) {
    // Any gate, auth or network failure leaves everything as it was; the next daily pass tries again.
    const reason = String((error as Error)?.message || error).slice(0, 80);
    await remember("NOT_OK", reason).catch(() => undefined);
    return { state: "NOT_OK", reason };
  }
}
