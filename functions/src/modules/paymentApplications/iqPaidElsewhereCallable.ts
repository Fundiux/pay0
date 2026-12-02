import { HttpsError, onCall } from "firebase-functions/v2/https";
import { db } from "../sharedCallables/helpers";
import { COMPLEMENT_SECRETS } from "./complementProviders";
import { resolveActor } from "./callables";
import { reconcilePaidInIqOtherDeposit } from "./iqPaidElsewhereAuto";

/**
 * Diagnostic only, superadmin: shows what the daily pass would do for one application (read-only in IQ, writes nothing anywhere).
 * Marking an application as paid in IQ with another deposit is done by the daily complement pass, never by hand.
 */
export const previewPaymentApplicationPaidInIq = onCall(
  { cors: true, timeoutSeconds: 120, memory: "256MiB", secrets: COMPLEMENT_SECRETS },
  async request => {
    const actor = await resolveActor(request);
    if (actor.role !== "superadmin") throw new HttpsError("permission-denied", "Solo un superadmin puede consultar este diagnostico.");
    const applicationId = String(request.data?.applicationId || "").trim();
    if (!applicationId || applicationId.includes("/")) throw new HttpsError("invalid-argument", "Falta la aplicacion.");
    const app = (await db.doc(`pagoAplicaciones/${applicationId}`).get()).data();
    if (!app || app.rootId !== actor.rootId) throw new HttpsError("not-found", "Aplicacion fuera del alcance autorizado.");
    return { ...(await reconcilePaidInIqOtherDeposit(applicationId, { write: false, force: true })), written: false };
  },
);
