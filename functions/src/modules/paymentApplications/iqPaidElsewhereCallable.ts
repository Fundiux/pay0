import { FieldValue } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { loginIqHttpDirect, toIqAuthContext } from "../iq/iqHttpAuth";
import { db } from "../sharedCallables/helpers";
import { logActivity } from "../../utils/logActivity";
import { resolveActor } from "./callables";
import { IQ_PAYMENT_APPLICATION_SECRETS, resolveIqAccess } from "./iqExecution";
import { evaluatePaidElsewhere, IQ_PAID_OTHER_DEPOSIT, selectPayingIqApplication } from "./iqPaidElsewhere";

const clean = (value: unknown) => String(value ?? "").trim();
type Json = Record<string, any>;

/**
 * Marks a PPD application as paid in IQ with another deposit. Superadmin only; verified live in IQ every time (invoice paid in
 * full, exactly one live application of the exact amount on a conciliated deposit of the same client and company). Writes only
 * IQ evidence on the application: pagos, plans and balances are never touched. confirm=true is required to write.
 */
export const markPaymentApplicationPaidInIq = onCall(
  { cors: true, timeoutSeconds: 120, memory: "256MiB", secrets: IQ_PAYMENT_APPLICATION_SECRETS },
  async request => {
    const actor = await resolveActor(request);
    if (actor.role !== "superadmin") throw new HttpsError("permission-denied", "Solo un superadmin puede marcar una aplicacion como pagada en IQ.");
    const applicationId = clean(request.data?.applicationId), confirm = request.data?.confirm === true;
    if (!applicationId || applicationId.includes("/")) throw new HttpsError("invalid-argument", "Falta la aplicacion.");
    const appRef = db.doc(`pagoAplicaciones/${applicationId}`);
    const app = (await appRef.get()).data();
    if (!app || app.rootId !== actor.rootId) throw new HttpsError("not-found", "Aplicacion fuera del alcance autorizado.");
    if (app.status !== "APLICADA" || app.invoiceType !== "PPD") throw new HttpsError("failed-precondition", "Solo aplica a una aplicacion PPD vigente.");
    if (app.iqApplicationStatus === "IQ_APPLIED" && app.iqActionExecuted === true) throw new HttpsError("failed-precondition", "La aplicacion ya esta confirmada en IQ.");
    const [solicitud, pago] = await Promise.all([db.doc(`solicitudes/${clean(app.solicitudId)}`).get(), db.doc(`pagos/${clean(app.pagoId)}`).get()]);
    const invoiceId = clean(solicitud.data()?.iqId || solicitud.data()?.iqFolio);
    const ownDepositId = clean(pago.data()?.iqDepositId || pago.data()?.iqDepositFolio || pago.data()?.originalIqEntityId);
    if (!/^\d+$/.test(invoiceId) || !/^\d+$/.test(ownDepositId)) throw new HttpsError("failed-precondition", "Falta el folio IQ de la factura o del deposito.");

    const access = await resolveIqAccess(actor, { movement: pago.data() || {} });
    const session = await loginIqHttpDirect({ apiOrigin: access.apiOrigin, credentials: { username: access.username, password: access.password } });
    const token = toIqAuthContext(session).bearerToken;
    const get = async (path: string, query: Record<string, string>) => {
      const url = new URL(path, access.apiOrigin);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      const response = await fetch(url, { method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new HttpsError("unavailable", `IQ respondio ${response.status}.`);
      return response.json() as Promise<Json[]>;
    };
    const invoice = (await get("/invoices", { limit: "5", "filter[id]": invoiceId })).find(row => clean(row?.id) === invoiceId);
    const paying = selectPayingIqApplication(await get("/payment_applications", { limit: "100", "filter[invoice_id]": invoiceId }), { invoiceId, amount: Number(app.montoAplicado) });
    const payingDepositId = paying.kind === "ONE" ? paying.depositId : "";
    const deposit = payingDepositId ? (await get("/deposits", { limit: "5", "filter[id]": payingDepositId })).find(row => clean(row?.id) === payingDepositId) : undefined;
    const verdict = evaluatePaidElsewhere({ invoice, deposit, paying, amount: Number(app.montoAplicado), ownDepositId });
    if (!verdict.ok) return { ok: false, written: false, reason: verdict.reason };
    if (!confirm) return { ok: true, written: false, wouldWrite: { iqApplicationId: verdict.applicationId, iqPaidDepositId: verdict.depositId } };

    await appRef.update({
      iqApplicationStatus: IQ_PAID_OTHER_DEPOSIT, iqApplicationId: verdict.applicationId, iqPaidDepositId: verdict.depositId,
      iqPaidOwnDepositId: ownDepositId, iqPaidVerifiedAt: FieldValue.serverTimestamp(), iqPaidVerifiedBy: actor.uid, updatedAt: FieldValue.serverTimestamp(),
    });
    await logActivity({
      event: "APLICACION_PAGADA_EN_IQ_OTRO_DEPOSITO", rootId: actor.rootId, actorUid: actor.uid, actorRole: actor.role,
      referenceId: applicationId, referenceType: "pagoAplicacion", referenceFolio: clean(app.folio),
      relatedEntityId: clean(app.solicitudId), relatedEntityType: "solicitud",
      description: `La aplicacion ${clean(app.folio)} ya estaba pagada en IQ con otro deposito; se registro la aplicacion de IQ.`,
    } as any);
    return { ok: true, written: true, iqApplicationId: verdict.applicationId, iqPaidDepositId: verdict.depositId };
  },
);
