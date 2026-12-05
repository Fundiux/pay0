import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { getFirestore } from "firebase-admin/firestore";

import { ensureAutomaticFacturamaDraftForSolicitud } from "./service";

const text = (value: unknown) => String(value ?? "").trim();
const MAX_DRAFTS_PER_CHANGE = 25;

// Every client field buildReceiver() reads. A change in any of them can complete a draft that was
// waiting for receiver data.
function receiverFingerprint(client: any): string {
  const profile = client?.fiscalProfile || {};
  return JSON.stringify([
    client?.rfc, client?.RFC, client?.name, client?.nombre, client?.razonSocial,
    client?.fiscalRegime, client?.regimenFiscal, client?.regimenFiscalReceptor, profile.regimenFiscal,
    client?.postalCode, client?.codigoPostal, client?.cp, client?.zipCode, profile.codigoPostal,
    client?.cfdiUse, client?.usoCfdi, client?.usoCFDI,
  ].map(text));
}

// Drafts created before the client's fiscal data was complete stay in AUTO_DRAFT_NEEDS_RECEIVER_DATA
// until something rebuilds them. When the client's fiscal data changes, rebuild those drafts with the
// same service that created them, so no manual repair step exists. Issued invoices are never touched
// (the service itself skips them) and only the waiting status is selected here.
export const revalidateReceiverDataDrafts = onDocumentWritten({ document: "clients/{clientId}", region: "us-central1", retry: false, maxInstances: 1, concurrency: 1, timeoutSeconds: 300, memory: "512MiB" }, async event => {
  const after = event.data?.after;
  if (!after?.exists) return;
  const before = event.data?.before;
  if (before?.exists && receiverFingerprint(before.data()) === receiverFingerprint(after.data())) return;
  const clientId = text(event.params.clientId);
  const pending = await getFirestore().collection("facturamaInvoices")
    .where("sourceClienteId", "==", clientId)
    .where("status", "==", "AUTO_DRAFT_NEEDS_RECEIVER_DATA")
    .limit(MAX_DRAFTS_PER_CHANGE)
    .get();
  for (const doc of pending.docs) {
    const invoice: any = doc.data() || {};
    const rootId = text(invoice.rootId);
    const solicitudId = text(invoice.sourceSolicitudId);
    if (!rootId || !solicitudId) continue;
    try {
      const result = await ensureAutomaticFacturamaDraftForSolicitud({ auth: { uid: rootId }, solicitudId, source: "SAT_CATALOG_REVALIDATION" });
      console.log("FACTURAMA_RECEIVER_REVALIDATED", { clientId, invoiceId: doc.id, status: (result as any).status || null, skipped: !!(result as any).skipped, reason: (result as any).reason || null });
    } catch (error) {
      console.error("FACTURAMA_RECEIVER_REVALIDATION_FAILED", clientId, doc.id, text(error instanceof Error ? error.message : error).slice(0, 200));
    }
  }
});
