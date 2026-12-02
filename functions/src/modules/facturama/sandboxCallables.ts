import { createHash } from "crypto";
import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { defineSecret } from "firebase-functions/params";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { assertAuthorized } from "../../utils/authGuard";
import { db, getMyUser, requireAuth } from "../sharedCallables/helpers";
import { finalizeSolicitudDocumentVersionTx } from "../solicitudDocuments/lifecycle";
import { cfdiCurrencyHoldReason, SAT_FISCAL_REGIMES } from "./satReceiverRules";
import { assertPay0Issuer, fiscalIssuerReason, PAY0_DISPATCH_ID, TROSTRE_RFC } from "./issuerGuard";
import { trostreIssueDate } from "./issueDate";
import { logActivityBatch } from "../../utils/logActivity";
import { isConfirmedFacturamaCancellation } from "./cancellationStatus";
import { facturamaCancellationBlock, PENDING_WINDOW_MS } from "./cancellationGuard";
import { cancellationNeedsPaymentReview } from "../../utils/solicitudCancellationState";
import { listFacturamaReps, markRepCancelled, publicRep, REP_CANCELLATION_CONFIRM_REQUIRED, repsToCancel, requestOneRepCancellation, type FacturamaRep } from "./repCancellation";
import { advanceCancellation, alertText, type ProcessPorts } from "./repCancellationProcess";
import { queueAutomaticClientDelivery } from "../documentDelivery/whatsappAutomaticDelivery";
import { satPaymentForm } from "./paymentTerms";

const USERNAME = defineSecret("FACTURAMA_SANDBOX_USERNAME");
const PASSWORD = defineSecret("FACTURAMA_SANDBOX_PASSWORD");
const SANDBOX_BASE_URL = "https://apisandbox.facturama.mx";
const PRODUCTION_BASE_URL = "https://api.facturama.mx";
type FacturamaEnvironment = "SANDBOX" | "PRODUCTION";

function clean(value: unknown, max = 254): string {
  return String(value ?? "").trim().slice(0, max);
}

function money(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
}

function xmlAttribute(tag: string, attribute: string): string {
  const escaped = attribute.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`\\s${escaped}\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')`, "i").exec(tag);
  return clean(match?.[1] || match?.[2] || "", 128);
}

function issuedCfdiMetadata(xmlBuffer: Buffer) {
  const xml = xmlBuffer.toString("utf8");
  const comprobante = /<(?:[\w-]+:)?Comprobante\b[^>]*>/i.exec(xml)?.[0] || "";
  const timbre = /<(?:[\w-]+:)?TimbreFiscalDigital\b[^>]*>/i.exec(xml)?.[0] || "";
  const serie = xmlAttribute(comprobante, "Serie") || null;
  const folio = xmlAttribute(comprobante, "Folio") || null;
  const uuid = xmlAttribute(timbre, "UUID").toUpperCase() || null;
  const fecha = xmlAttribute(comprobante, "Fecha") || null;
  const display = folio ? (serie && !folio.toUpperCase().startsWith(serie.toUpperCase()) ? `${serie}${folio}` : folio) : uuid;
  const rawTotal = xmlAttribute(comprobante, "Total");
  const total = rawTotal && Number.isFinite(Number(rawTotal)) ? money(rawTotal) : null;
  return { serie, folio, uuid, fecha, display, total };
}

function authorization(): string {
  const username = clean(USERNAME.value(), 500);
  const password = clean(PASSWORD.value(), 500);
  if (!username || !password) throw new HttpsError("failed-precondition", "Credenciales sandbox Facturama no configuradas.");
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

/** Facturama's Message is generic; the rejected fields come in ModelState. */
function facturamaErrorDetail(parsed: any, body: string): string {
  const message = String(parsed?.Message || parsed?.message || "").trim();
  const state = parsed?.ModelState && typeof parsed.ModelState === "object" ? Object.entries(parsed.ModelState) : [];
  const fields = state.map(([field, errors]) => `${field}: ${([] as unknown[]).concat(errors).join(" ")}`).join("; ");
  return [message, fields].filter(Boolean).join(" | ") || String(body || "").trim();
}

async function requestFacturama(baseUrl: string, path: string, init: RequestInit = {}): Promise<any> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { Authorization: authorization(), Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers || {}) },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.text();
  let parsed: any = null;
  try { parsed = body ? JSON.parse(body) : null; } catch { parsed = body; }
  if (!response.ok) {
    const detail = clean(facturamaErrorDetail(parsed, body) || `HTTP ${response.status}`, 1000);
    throw Object.assign(new HttpsError(response.status === 401 || response.status === 403 ? "permission-denied" : "failed-precondition", `Facturama ${baseUrl.includes("apisandbox") ? "sandbox" : "producción"} rechazó la solicitud (${response.status}): ${detail}`), { providerStatus: response.status });
  }
  return parsed;
}

function issuerConfig(company: any, config: any) {
  const fiscalRegime = clean(config?.fiscalRegime || company?.fiscalRegime || company?.regimenFiscal, 3);
  const expeditionPlace = clean(config?.expeditionPlace || company?.postalCode || company?.codigoPostal, 5);
  const name = clean(config?.issuerName || company?.razonSocial || company?.nombre, 254).toUpperCase();
  const rfc = clean(company?.rfc, 13).toUpperCase();
  if (!/^\d{3}$/.test(fiscalRegime) || !/^\d{5}$/.test(expeditionPlace) || !name || !rfc) {
    throw new HttpsError("failed-precondition", "Configura razon social, regimen fiscal y codigo postal de expedicion del emisor.");
  }
  return { fiscalRegime, expeditionPlace, name, rfc };
}

async function saveIssuedDocument(input: {
  rootId: string; solicitud: any; solicitudId: string; uid: string; invoiceId: string;
  environment: FacturamaEnvironment; type: "FACTURA_XML" | "FACTURA_PDF" | "ACUSE_CANCELACION_CFDI"; contentType: string; extension: string; buffer: Buffer;
  // Several acuses of one solicitud (one per complement plus the invoice) coexist: each has its own key, so none replaces another.
  variant?: { key: string; label?: string };
}) {
  const sha256 = createHash("sha256").update(input.buffer).digest("hex");
  const uploadId = createHash("sha256").update(`${input.rootId}:${input.invoiceId}:${input.environment}:${input.type}${input.variant ? `:${input.variant.key}` : ""}`).digest("hex");
  const previous = await db.collection("uploads").doc(uploadId).get();
  if (previous.exists && ["REPLACED", "INACTIVE"].includes(String(previous.data()?.status))) throw new HttpsError("failed-precondition", "El documento fiscal fue reemplazado; revisa el expediente antes de reintentar.");
  if (previous.exists && previous.data()?.status === "READY") {
    if (previous.data()?.active !== true) throw new HttpsError("failed-precondition", "El documento fiscal fue reemplazado; revisa el expediente antes de reintentar.");
    return { uploadId, storagePath: String(previous.data()?.storagePath || ""), sha256: String(previous.data()?.sha256 || ""), version: Number(previous.data()?.version || 1) };
  }
  const folio = clean(input.solicitud.folio || input.solicitudId, 80);
  const filename = input.type === "ACUSE_CANCELACION_CFDI" ? `ACUSE-CANCELACION-${input.variant?.label ? `${input.variant.label}-` : ""}${folio}.${input.extension}` : `CFDI-${folio}.${input.extension}`;
  const storagePath = `roots/${input.rootId}/solicitudes/${input.solicitudId}/docs/${input.type}/${uploadId}-${filename}`;
  await admin.storage().bucket().file(storagePath).save(input.buffer, {
    resumable: false, contentType: input.contentType,
    metadata: { metadata: { uploadid: uploadId, sha256, facturamainvoiceid: input.invoiceId, environment: input.environment } },
  });
  const ref = db.collection("uploads").doc(uploadId);
  await ref.set({
    rootId: input.rootId, adminId: input.solicitud.adminId || input.rootId,
    clienteId: input.solicitud.clienteId || input.solicitud.clientId || null,
    clienteNombre: input.solicitud.clienteNombre || input.solicitud.clientName || null,
    companyId: input.solicitud.companyId || null, empresaNombre: input.solicitud.empresaNombre || input.solicitud.companyName || null,
    entityType: "solicitudes", entityId: input.solicitudId, solicitudId: input.solicitudId,
    solicitudFolio: input.solicitud.folio || null, documentType: input.type,
    documentTypeLabel: input.type === "FACTURA_XML" ? "Factura XML" : input.type === "FACTURA_PDF" ? "Factura PDF" : "Acuse de Cancelacion CFDI",
    originalName: filename, filename, contentType: input.contentType, sizeBytes: input.buffer.length,
    storagePath, sha256, integrityHashAlgorithm: "SHA-256", integritySealStatus: "HASH_SERVER_GENERATED",
    generatedBySystem: true, generatedByModule: "facturama", facturamaInvoiceId: input.invoiceId,
    facturamaEnvironment: input.environment, status: "PENDING", active: false, version: null,
    ...(input.variant ? { complementKey: input.variant.key } : {}),
    createdBy: input.uid, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
  });
  let version = 1;
  await db.runTransaction(async tx => {
    version = await finalizeSolicitudDocumentVersionTx({
      tx, db, rootId: input.rootId, solicitudId: input.solicitudId, documentType: input.type,
      uploadId, uploadRef: ref, mode: "update", ...(input.variant ? { complementKey: input.variant.key } : {}),
      readyPatch: { finalizedBy: input.uid, finalizedAt: FieldValue.serverTimestamp(), integritySealStatus: "SEALED", integritySealedAt: FieldValue.serverTimestamp(), integritySealedBy: input.uid },
    });
  });
  return { uploadId, storagePath, sha256, version };
}

export const saveFacturamaIssuerConfig = onCall(
  { region: "us-central1", timeoutSeconds: 30, memory: "256MiB" },
  async request => {
    const uid = requireAuth(request); const user = await getMyUser(uid);
    assertAuthorized(request.auth, user, { allowedRoles: ["superadmin"] });
    const rootId = clean(user?.rootId || uid, 128); const companyId = clean(request.data?.companyId, 128);
    const { company } = await assertPay0Issuer({ db, rootId, companyId, requireCsd: false });
    const config = issuerConfig(company, request.data);
    await db.doc(`facturamaIssuerConfigs/${companyId}`).set({ rootId, companyId, issuerName: config.name, fiscalRegime: config.fiscalRegime, expeditionPlace: config.expeditionPlace, updatedBy: uid, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return { ok: true, companyId, ...config };
  },
);

async function issueFacturamaInvoice(request: any, options: { environment: FacturamaEnvironment; baseUrl: string; requireProductionConfirmation?: boolean }) {
    if (options.requireProductionConfirmation && clean(request.data?.confirmation, 64) !== "EMITIR_CFDI_REAL") {
      throw new HttpsError("failed-precondition", "Confirma explícitamente la emisión fiscal real.");
    }
    const uid = requireAuth(request); const user = await getMyUser(uid);
    assertAuthorized(request.auth, user, { allowedRoles: ["superadmin"] });
    const rootId = clean(user?.rootId || uid, 128); const invoiceId = clean(request.data?.invoiceId, 128);
    if (!invoiceId) throw new HttpsError("invalid-argument", "invoiceId requerido.");
    const invoiceRef = db.doc(`facturamaInvoices/${invoiceId}`); const invoiceSnap = await invoiceRef.get();
    if (!invoiceSnap.exists) throw new HttpsError("not-found", "Borrador no encontrado.");
    const invoice: any = invoiceSnap.data() || {};
    if (clean(invoice.rootId, 128) !== rootId) throw new HttpsError("permission-denied", "Borrador fuera de alcance.");
    await assertPay0Issuer({ db, rootId, companyId: clean(invoice.companyId, 128) });
    if (invoice.fiscalValidation?.status !== "VALID") throw new HttpsError("failed-precondition", "El borrador no tiene validación fiscal vigente.");
    const issuedStatus = `${options.environment}_ISSUED`;
    const emittingStatus = `${options.environment}_EMITTING`;
    const errorStatus = `${options.environment}_ERROR`;
    if (invoice.facturamaCfdiId && clean(invoice.facturamaEnvironment || invoice.environment, 16) !== options.environment) {
      throw new HttpsError("failed-precondition", "El borrador ya tiene un CFDI asociado a otro ambiente y no puede reutilizarse para emitir en producción.");
    }
    const solicitudId = clean(invoice.sourceSolicitudId, 128);
    if (!solicitudId) throw new HttpsError("failed-precondition", "El borrador no esta ligado a una Solicitud.");
    const [companySnap, configSnap, solicitudSnap] = await Promise.all([db.doc(`companies/${invoice.companyId}`).get(), db.doc(`facturamaIssuerConfigs/${invoice.companyId}`).get(), db.doc(`solicitudes/${solicitudId}`).get()]);
    if (!companySnap.exists || !solicitudSnap.exists) throw new HttpsError("failed-precondition", "Emisor o Solicitud no encontrados.");
    if (companySnap.data()?.rootId !== rootId || solicitudSnap.data()?.rootId !== rootId ||
        (solicitudSnap.data()?.companyId || solicitudSnap.data()?.empresaId) !== invoice.companyId ||
        solicitudSnap.data()?.despachoId !== PAY0_DISPATCH_ID ||
        (configSnap.exists && configSnap.data()?.rootId !== rootId)) throw new HttpsError("permission-denied", "Emisor, configuración o solicitud fuera del ámbito del CFDI.");
    if (invoice.status === issuedStatus && invoice.facturamaCfdiId) return { ok: true, reused: true, invoiceId, status: invoice.status, facturamaCfdiId: invoice.facturamaCfdiId, uuid: invoice.uuid || null };
    const issuer = issuerConfig(companySnap.data(), configSnap.data()); const solicitud: any = solicitudSnap.data() || {};
    const folio = clean(solicitud.folio || invoiceId, 40).replace(/[^A-Za-z0-9_-]/g, "");
    const items = (invoice.concepts || []).map((item: any) => {
      const subtotal = money(Number(item.quantity) * Number(item.unitPrice)); const taxable = item.taxObject === "02";
      const tax = taxable ? money(subtotal * 0.16) : 0;
      return { ProductCode: item.productCode, Description: item.description, Unit: item.unit, UnitCode: item.unitCode, Quantity: item.quantity, UnitPrice: item.unitPrice, Subtotal: subtotal, TaxObject: item.taxObject, ...(taxable ? { Taxes: [{ Total: tax, Name: "IVA", Base: subtotal, Rate: 0.16, IsRetention: false }] } : {}), Total: money(subtotal + tax) };
    });
    const payload = { NameId: 1, CfdiType: "I", ExpeditionPlace: issuer.expeditionPlace, Folio: folio, PaymentForm: satPaymentForm(invoice.paymentMethod, invoice.paymentForm), PaymentMethod: invoice.paymentMethod, Currency: invoice.currency || "MXN", Issuer: { FiscalRegime: issuer.fiscalRegime, Rfc: issuer.rfc, Name: issuer.name }, Receiver: { Rfc: invoice.receiver.rfc, Name: clean(invoice.receiver.name, 254).toUpperCase(), CfdiUse: invoice.receiver.cfdiUse, FiscalRegime: invoice.receiver.fiscalRegime, TaxZipCode: invoice.receiver.postalCode }, Items: items, ...(clean(solicitud.ordenCompraFolio, 100) ? { OrderNumber: clean(solicitud.ordenCompraFolio, 100) } : {}) }; // White-label: no PAY0 text or internal folio in what the client sees.
    // Optional back-dated issue date: Trostre only, production only, SAT 72h window.
    const requestedIssueDate = clean(request.data?.issueDate, 10);
    if (requestedIssueDate) {
      if (options.environment !== "PRODUCTION" || issuer.rfc !== TROSTRE_RFC) throw new HttpsError("failed-precondition", "La fecha de emisión manual solo está habilitada para Trostre en producción.");
      Object.assign(payload, { Date: trostreIssueDate(requestedIssueDate) });
    }
    const replacementOfUuid = clean(solicitud.replacementOfUuid, 64).toUpperCase();
    if (solicitud.replacementOfSolicitudId && !/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(replacementOfUuid)) {
      throw new HttpsError("failed-precondition", "La sustitucion no tiene UUID original valido para la relacion 04.");
    }
    if (solicitud.replacementOfSolicitudId && solicitud.replacementOcStatus !== "UPLOADED") {
      throw new HttpsError("failed-precondition", "La sustitucion requiere una nueva Orden de Compra finalizada.");
    }
    if (replacementOfUuid) Object.assign(payload, { Relations: { Type: "04", Cfdis: [{ Uuid: replacementOfUuid }] } });
    const configuredLogoUrl = clean((companySnap.data() as any)?.facturamaLogoUrl || (companySnap.data() as any)?.logoUrl, 1000);
    const issuerLogoUrl = configuredLogoUrl || (issuer.rfc === "TRO230717L64" ? "https://pay-0-system.web.app/brand/Trostre.png" : "");
    if (issuerLogoUrl) Object.assign(payload, { LogoUrl: issuerLogoUrl });
    let claimedInvoice: any = invoice;
    await db.runTransaction(async tx => {
      const currentSnap = await tx.get(invoiceRef);
      const source = await tx.get(db.doc(`solicitudes/${solicitudId}`));
      const currentCompany = await tx.get(db.doc(`companies/${invoice.companyId}`));
      const currentDispatch = await tx.get(db.doc(`despachos/${PAY0_DISPATCH_ID}`));
      const currentConfig = await tx.get(db.doc(`facturamaIssuerConfigs/${invoice.companyId}`));
      const issuerReason = fiscalIssuerReason({ rootId, companyId: invoice.companyId, company: currentCompany.data(), dispatch: currentDispatch.data(), config: currentConfig.data() });
      if (issuerReason || source.get("rootId") !== rootId || source.get("despachoId") !== PAY0_DISPATCH_ID ||
          (source.get("companyId") || source.get("empresaId")) !== invoice.companyId ||
          currentSnap.get("companyId") !== invoice.companyId) throw new HttpsError("failed-precondition", `Emisor Facturama no autorizado: ${issuerReason || "SOURCE_SCOPE_MISMATCH"}.`);
      if (!source.exists || source.get("isDeleted") || source.get("deletedAt") || source.get("status") === "ELIMINADA") throw new HttpsError("failed-precondition", "Solicitud eliminada; no se emite.");
      if (!currentSnap.exists) throw new HttpsError("not-found", "Borrador no encontrado.");
      const current: any = currentSnap.data() || {};
      if (clean(current.rootId, 128) !== rootId) throw new HttpsError("permission-denied", "Borrador fuera de alcance.");
      if (current.status === issuedStatus && current.facturamaCfdiId) {
        claimedInvoice = current;
        return;
      }
      if (current.status === emittingStatus) throw new HttpsError("aborted", "Ya existe una emisión en proceso; no se reintenta para evitar duplicados.");
      // Checked on the fresh records: drafts were validated before these rules existed.
      if (!current.facturamaCfdiId) {
        const currencyHold = cfdiCurrencyHoldReason(source.data());
        if (currencyHold) throw new HttpsError("failed-precondition", currencyHold);
        if (!SAT_FISCAL_REGIMES.has(clean(current.receiver?.fiscalRegime, 3))) throw new HttpsError("failed-precondition", "El régimen fiscal del receptor no existe en el catálogo del SAT. Corrígelo en la ficha del cliente o en la OC.");
      }
      claimedInvoice = current;
      tx.update(invoiceRef, { status: emittingStatus, facturamaEnvironment: options.environment, facturamaAttemptedAt: FieldValue.serverTimestamp(), facturamaAttemptedBy: uid, updatedAt: FieldValue.serverTimestamp() });
    });
    if (claimedInvoice.status === issuedStatus && claimedInvoice.facturamaCfdiId) {
      return { ok: true, reused: true, invoiceId, status: claimedInvoice.status, facturamaCfdiId: claimedInvoice.facturamaCfdiId, uuid: claimedInvoice.uuid || null };
    }
    try {
      let issued: any = null;
      let cfdiId = clean(claimedInvoice.facturamaCfdiId, 256);
      if (!cfdiId) {
        issued = await requestFacturama(options.baseUrl, "/api-lite/3/cfdis", { method: "POST", body: JSON.stringify(payload) });
        cfdiId = clean(issued?.Id || issued?.id, 256);
        if (!cfdiId) throw new Error("Facturama no devolvio Id de CFDI.");
        await invoiceRef.update({ facturamaCfdiId: cfdiId, facturamaAcceptedAt: FieldValue.serverTimestamp(), facturamaEnvironment: options.environment, updatedAt: FieldValue.serverTimestamp() });
      }
      const [xmlResult, pdfResult] = await Promise.all([requestFacturama(options.baseUrl, `/api/Cfdi/xml/issuedLite/${encodeURIComponent(cfdiId)}`), requestFacturama(options.baseUrl, `/api/Cfdi/pdf/issuedLite/${encodeURIComponent(cfdiId)}`)]);
      const xml = Buffer.from(clean(xmlResult?.Content, 20_000_000), "base64"); const pdf = Buffer.from(clean(pdfResult?.Content, 20_000_000), "base64");
      if (!xml.length || !pdf.length) throw new Error("Facturama no devolvio XML/PDF.");
      const [xmlDoc, pdfDoc] = await Promise.all([saveIssuedDocument({ rootId, solicitud, solicitudId, uid, invoiceId, environment: options.environment, type: "FACTURA_XML", contentType: "application/xml", extension: "xml", buffer: xml }), saveIssuedDocument({ rootId, solicitud, solicitudId, uid, invoiceId, environment: options.environment, type: "FACTURA_PDF", contentType: "application/pdf", extension: "pdf", buffer: pdf })]);
      const xmlMetadata = issuedCfdiMetadata(xml);
      const uuid = clean(xmlMetadata.uuid || issued?.Complement?.TaxStamp?.Uuid || issued?.Uuid || issued?.uuid || claimedInvoice.uuid, 64).toUpperCase();
      const solicitudPatch: Record<string, unknown> = {
        facturamaAutoDraftStatus: issuedStatus, facturamaInvoiceId: invoiceId,
        facturaXmlUploadId: xmlDoc.uploadId, facturaPdfUploadId: pdfDoc.uploadId,
        facturamaEnvironment: options.environment,
        facturaSerie: xmlMetadata.serie, facturaFolio: xmlMetadata.folio,
        facturaDisplay: xmlMetadata.display, numFactura: xmlMetadata.display,
        facturaFecha: xmlMetadata.fecha, facturaMetadataSource: "FACTURAMA_XML",
        facturaMetadataUpdatedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      };
      const materialityPatch: Record<string, unknown> = {
        facturamaInvoiceId: invoiceId, facturaXmlUploadId: xmlDoc.uploadId,
        facturaPdfUploadId: pdfDoc.uploadId, facturamaEnvironment: options.environment,
        facturaFolio: xmlMetadata.folio, facturaDisplay: xmlMetadata.display,
        facturaFecha: xmlMetadata.fecha, updatedAt: FieldValue.serverTimestamp(),
      };
      if (options.environment === "PRODUCTION") { solicitudPatch.facturaUuid = uuid || null; solicitudPatch.uuidCfdi = uuid || null; materialityPatch.facturamaUuid = uuid || null; }
      else { solicitudPatch.facturaUuidSandbox = uuid || null; materialityPatch.facturamaSandboxUuid = uuid || null; }
      // Publish the local fiscal result atomically after both files exist.
      // A failed commit leaves all three records unchanged and preserves cfdiId.
      const fiscalBatch = db.batch();
      fiscalBatch.update(invoiceRef, { status: issuedStatus, environment: options.environment, productionBlocked: options.environment !== "PRODUCTION", facturamaCfdiId: cfdiId, uuid: uuid || null, facturamaIssuedAt: FieldValue.serverTimestamp(), xmlUploadId: xmlDoc.uploadId, pdfUploadId: pdfDoc.uploadId, updatedAt: FieldValue.serverTimestamp() });
      fiscalBatch.set(solicitudSnap.ref, solicitudPatch, { merge: true });
      fiscalBatch.set(db.doc(`materialityOperations/${solicitudId}`), { ...materialityPatch, rootId, solicitudId }, { merge: true });
      fiscalBatch.update(invoiceRef, { total: xmlMetadata.total });
      logActivityBatch(fiscalBatch, db, { event: "FACTURA_EMITIDA", rootId, actorUid: uid,
        referenceId: solicitudId, referenceType: "SOLICITUD", amount: xmlMetadata.total,
        description: `CFDI ${options.environment} vinculado al expediente.`,
        extra: { invoiceId, environment: options.environment, uuid },
      }, db.collection("pay0ActivityLog").doc(`factura-issued-${invoiceId}`));
      await fiscalBatch.commit();
      if (options.environment === "PRODUCTION" && solicitud.replacementOfSolicitudId && uuid) {
        try {
          const originalRef = db.doc(`solicitudes/${clean(solicitud.replacementOfSolicitudId, 128)}`);
          const originalSnap = await originalRef.get();
          const original: any = originalSnap.data() || {};
          const originalInvoiceId = clean(original.facturamaInvoiceId, 128);
          const originalInvoiceSnap = originalInvoiceId ? await db.doc(`facturamaInvoices/${originalInvoiceId}`).get() : null;
          const originalInvoice: any = originalInvoiceSnap?.data() || {};
          if (!originalSnap.exists || clean(original.rootId, 128) !== rootId || !originalInvoice.facturamaCfdiId || !originalInvoiceSnap) throw new Error("No se encontro el CFDI original.");
          await assertPay0Issuer({ db, rootId, companyId: clean(original.companyId || original.empresaId, 128) });
          if (original.despachoId !== PAY0_DISPATCH_ID || originalInvoice.companyId !== (original.companyId || original.empresaId)) throw new Error("FACTURAMA_REPLACEMENT_ISSUER_SCOPE");
          let repWait: string | null = null;
          if (repsToCancel(await listFacturamaReps(db, rootId, originalRef.id)).length) {
            if (!original.repCancellationConfirmedAt) repWait = REP_CANCELLATION_CONFIRM_REQUIRED;
            else {
              await originalRef.set({ cancellationProcess: { active: true, motive: "01", uuidReplacement: uuid, replacementSolicitudId: solicitudId, startedBy: uid, startedAt: FieldValue.serverTimestamp() }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
              const summary = await advanceCancellation(cancellationPorts({ uid, actorRole: "superadmin", rootId, solicitudId: originalRef.id, sol: original, motive: "01", replacement: uuid, onOriginal: () => undefined }), { repsOnly: true });
              if (summary.phase === "REPS") repWait = "WAITING_REP_CANCELLATION";
            }
          }
          if (repWait) throw Object.assign(new Error(repWait), { repWait });
          const cancelResult = await requestFacturama(PRODUCTION_BASE_URL, `/api-lite/cfdis/${encodeURIComponent(originalInvoice.facturamaCfdiId)}?${new URLSearchParams({ motive: "01", uuidReplacement: uuid }).toString()}`, { method: "DELETE" });
          const cancellationStatus = clean(cancelResult?.Status || cancelResult?.status, 32).toUpperCase() || "REQUESTED";
          const cancellationTerminal = isConfirmedFacturamaCancellation(cancellationStatus);
          await Promise.all([
            originalRef.set({
              uuidCfdiSustituido: clean(original.facturaUuid || original.uuidCfdi, 64).toUpperCase() || null,
              uuidCfdiSustituto: uuid, relatedSolicitudId: solicitudId,
              relatedSolicitudFolio: solicitud.folio || null,
              facturamaCancellationStatus: cancellationStatus,
              sustitucionStatus: cancellationTerminal ? "CANCELADA_SAT" : "CANCELACION_SOLICITADA",
              ...(cancellationTerminal ? { status: "CANCELADA" } : {}),
              updatedAt: FieldValue.serverTimestamp(),
            }, { merge: true }),
            solicitudSnap.ref.set({
              uuidCfdiSustituido: replacementOfUuid, uuidCfdiSustituto: uuid,
              replacementUuid: uuid, replacementCancellationStatus: cancellationStatus,
              updatedAt: FieldValue.serverTimestamp(),
            }, { merge: true }),
            originalInvoiceSnap.ref.set({ cancellationStatus, cancellationMotive: "01", cancellationUuidReplacement: uuid, updatedAt: FieldValue.serverTimestamp() }, { merge: true }),
          ]);
        } catch (cancellationError: any) {
          if (cancellationError?.repWait) await solicitudSnap.ref.set({ replacementCancellationStatus: cancellationError.repWait, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
          else await solicitudSnap.ref.set({ replacementCancellationStatus: "ERROR", replacementCancellationError: clean(cancellationError?.message || cancellationError, 1000), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        }
      }
      return { ok: true, reused: false, invoiceId, status: issuedStatus, facturamaCfdiId: cfdiId, uuid: uuid || null, xmlUploadId: xmlDoc.uploadId, pdfUploadId: pdfDoc.uploadId };
    } catch (error: any) {
      await invoiceRef.update({ status: errorStatus, facturamaLastError: clean(error?.message || error, 1500), facturamaFailedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      if (error instanceof HttpsError) throw error;
      throw new HttpsError("internal", clean(error?.message || "Fallo al emitir CFDI.", 1500));
    }
}

export const issueFacturamaSandboxInvoice = onCall(
  { region: "us-central1", timeoutSeconds: 120, memory: "512MiB", secrets: [USERNAME, PASSWORD] },
  async request => issueFacturamaInvoice(request, { environment: "SANDBOX", baseUrl: SANDBOX_BASE_URL }),
);

export const issueFacturamaProductionInvoice = onCall(
  { region: "us-central1", timeoutSeconds: 120, memory: "512MiB", secrets: [USERNAME, PASSWORD] },
  async request => issueFacturamaInvoice(request, { environment: "PRODUCTION", baseUrl: PRODUCTION_BASE_URL, requireProductionConfirmation: true }),
);

// Repairs only missing metadata for CFDIs already issued before PAY0 parsed
// the response XML. It never emits, cancels, replaces, or uploads a document.
export const reconcileFacturamaIssuedMetadata = onCall(
  { region: "us-central1", timeoutSeconds: 120, memory: "512MiB", secrets: [USERNAME, PASSWORD] },
  async request => {
    const uid = requireAuth(request); const user = await getMyUser(uid);
    assertAuthorized(request.auth, user, { allowedRoles: ["superadmin"] });
    const rootId = clean(user?.rootId || uid, 128);
    const invoices = await db.collection("facturamaInvoices").where("rootId", "==", rootId).where("environment", "==", "PRODUCTION").limit(50).get();
    let repaired = 0; let skipped = 0; let failed = 0;
    for (const invoiceSnap of invoices.docs) {
      const invoice: any = invoiceSnap.data() || {};
      if (!String(invoice.status || "").toUpperCase().endsWith("_ISSUED") || !invoice.facturamaCfdiId || !invoice.sourceSolicitudId) { skipped++; continue; }
      const solicitudRef = db.doc(`solicitudes/${clean(invoice.sourceSolicitudId, 128)}`);
      const solicitudSnap = await solicitudRef.get(); const solicitud: any = solicitudSnap.data() || {};
      if (!solicitudSnap.exists || clean(solicitud.rootId, 128) !== rootId || (clean(solicitud.facturaDisplay, 128) && clean(solicitud.facturaFecha, 64))) { skipped++; continue; }
      try {
        await assertPay0Issuer({ db, rootId, companyId: clean(invoice.companyId, 128) });
        if (solicitud.despachoId !== PAY0_DISPATCH_ID || (solicitud.companyId || solicitud.empresaId) !== invoice.companyId) { skipped++; continue; }
        const xmlResult = await requestFacturama(PRODUCTION_BASE_URL, `/api/Cfdi/xml/issuedLite/${encodeURIComponent(clean(invoice.facturamaCfdiId, 256))}`);
        const metadata = issuedCfdiMetadata(Buffer.from(clean(xmlResult?.Content, 20_000_000), "base64"));
        if (!metadata.folio && !metadata.uuid) { failed++; continue; }
        const patch = { facturaSerie: metadata.serie, facturaFolio: metadata.folio, facturaDisplay: metadata.display, numFactura: metadata.display, facturaFecha: metadata.fecha, facturaMetadataSource: "FACTURAMA_XML_RECONCILED", facturaMetadataUpdatedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() };
        await Promise.all([
          solicitudRef.set({ ...patch, ...(metadata.uuid ? { facturaUuid: metadata.uuid, uuidCfdi: metadata.uuid } : {}) }, { merge: true }),
          invoiceSnap.ref.set({ ...patch, ...(metadata.uuid ? { uuid: metadata.uuid } : {}) }, { merge: true }),
          db.doc(`materialityOperations/${clean(invoice.sourceSolicitudId, 128)}`).set({ facturaFolio: metadata.folio, facturaDisplay: metadata.display, facturaFecha: metadata.fecha, ...(metadata.uuid ? { facturamaUuid: metadata.uuid } : {}), updatedAt: FieldValue.serverTimestamp() }, { merge: true }),
        ]);
        repaired++;
      } catch { failed++; }
    }
    return { ok: true, repaired, skipped, failed };
  },
);

export const cancelFacturamaProductionInvoice = onCall(
  { region: "us-central1", timeoutSeconds: 60, memory: "256MiB", secrets: [USERNAME, PASSWORD] },
  async request => {
    const uid = requireAuth(request); const user = await getMyUser(uid);
    assertAuthorized(request.auth, user, { allowedRoles: ["superadmin"] });
    const rootId = clean(user?.rootId || uid, 128); const solicitudId = clean(request.data?.solicitudId, 128);
    const motive = clean(request.data?.motive, 2); const replacement = clean(request.data?.uuidReplacement, 64).toUpperCase();
    if (!solicitudId || !["01", "02", "03", "04"].includes(motive)) throw new HttpsError("invalid-argument", "Solicitud y motivo SAT válidos son requeridos.");
    if (motive === "01" && !/^[0-9A-F]{8}-[0-9A-F-]{27}$/.test(replacement)) throw new HttpsError("invalid-argument", "Motivo 01 requiere UUID sustituto.");
    return cancelInvoiceCore({ uid, actorRole: "superadmin", rootId, solicitudId, motive, replacement, confirmRep: request.data?.confirmRepCancellation === true });
  },
);

// The cancellation of one invoice. The callable above and the cancellation process (scheduler) both run it.
export async function cancelInvoiceCore(input: { uid: string; actorRole: string; rootId: string; solicitudId: string; motive: string; replacement: string; confirmRep: boolean }): Promise<any> {
    const { uid, rootId, solicitudId, motive, replacement } = input;
    const solSnap = await db.doc(`solicitudes/${solicitudId}`).get(); if (!solSnap.exists) throw new HttpsError("not-found", "Solicitud no encontrada.");
    const sol: any = solSnap.data() || {}; if (clean(sol.rootId, 128) !== rootId) throw new HttpsError("permission-denied", "Solicitud fuera de alcance.");
    await assertPay0Issuer({ db, rootId, companyId: clean(sol.companyId || sol.empresaId, 128) });
    if (sol.despachoId !== PAY0_DISPATCH_ID) throw new HttpsError("failed-precondition", "La Solicitud no pertenece al despacho PAY0.");
    const invoiceId = clean(sol.facturamaInvoiceId, 128); if (!invoiceId) throw new HttpsError("failed-precondition", "La Solicitud no tiene CFDI Facturama.");
    const invRef = db.doc(`facturamaInvoices/${invoiceId}`); const invSnap = await invRef.get(); const inv: any = invSnap.data() || {};
    if (!invSnap.exists || clean(inv.rootId, 128) !== rootId || inv.environment !== "PRODUCTION" || !inv.facturamaCfdiId) throw new HttpsError("failed-precondition", "CFDI productivo Facturama no disponible.");
    if (inv.companyId !== (sol.companyId || sol.empresaId) || inv.sourceSolicitudId !== solicitudId) throw new HttpsError("failed-precondition", "CFDI fuera del emisor de la Solicitud.");
    // A live complemento de pago makes the invoice "no cancelable" for the SAT: the complements are cancelled first, with the owner's confirmation.
    if (repsToCancel(await listFacturamaReps(db, rootId, solicitudId)).length) {
      if (!input.confirmRep && !sol.repCancellationConfirmedAt)
        throw new HttpsError("failed-precondition", "Esta factura tiene complementos de pago vigentes. Cancelarla cancela también esos complementos; confirma para continuar.", { code: REP_CANCELLATION_CONFIRM_REQUIRED, reps: (await listFacturamaReps(db, rootId, solicitudId)).map(publicRep) });
      await solSnap.ref.set({ cancellationProcess: { active: true, motive, uuidReplacement: replacement || null, startedBy: uid, startedAt: FieldValue.serverTimestamp() }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      let originalResult: any = null;
      const summary = await advanceCancellation(cancellationPorts({ uid, actorRole: input.actorRole, rootId, solicitudId, sol, motive, replacement, onOriginal: result => { originalResult = result; } }));
      if (originalResult) return originalResult;
      return { ok: true, status: summary.phase === "DONE" ? "CANCELED" : "WAITING_REP_CANCELLATION", terminal: summary.phase === "DONE", uuid: inv.uuid || sol.facturaUuid || null,
        message: "Los complementos de pago se están cancelando; la factura se cancela cuando el SAT los confirme y se te avisa si algo no se confirma en 72 horas." };
    }
    let previousMotive: unknown = null;
    // Two clicks or two users must reach Facturama only once.
    await db.runTransaction(async tx => {
      const latest: any = (await tx.get(invRef)).data() || {};
      const current: any = (await tx.get(solSnap.ref)).data() || {};
      const applications = await tx.get(db.collection("pagoAplicaciones").where("rootId", "==", rootId).where("solicitudId", "==", solicitudId));
      const appliedPayments = applications.docs.filter(row => clean(row.data().status, 32).toUpperCase() === "APLICADA").length;
      const reason = facturamaCancellationBlock({ solicitud: current, invoice: latest, motive, appliedPayments });
      if (reason) throw new HttpsError("failed-precondition", reason);
      previousMotive = current.motivoCancelacionSAT ?? null;
      tx.set(invRef, { cancellationStatus: "REQUESTING", cancellationRequestedAt: FieldValue.serverTimestamp(), cancellationRequestedBy: uid, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      // Payment applications read this same document in their transaction, so the
      // lock has to close here and not when Facturama answers.
      tx.set(solSnap.ref, { facturamaCancellationStatus: "REQUESTED", motivoCancelacionSAT: motive, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    });
    const qs = new URLSearchParams({ motive, ...(replacement ? { uuidReplacement: replacement } : {}) });
    let result: any;
    try {
      result = await requestFacturama(PRODUCTION_BASE_URL, `/api-lite/cfdis/${encodeURIComponent(inv.facturamaCfdiId)}?${qs.toString()}`, { method: "DELETE" });
    } catch (error: any) {
      // Only a 4xx proves it was not cancelled. After a timeout or a 5xx the DELETE
      // may have landed, so it stays open and the scheduled check settles it.
      const rejected = Number(error?.providerStatus) >= 400 && Number(error?.providerStatus) < 500;
      const failure = db.batch();
      failure.set(invRef, { cancellationStatus: rejected ? "REQUEST_FAILED" : "REQUEST_UNCERTAIN", cancellationMotive: motive, cancellationError: clean(error?.message || error, 500), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      failure.set(solSnap.ref, { facturamaCancellationStatus: rejected ? "REQUEST_FAILED" : "PENDING", ...(rejected ? { motivoCancelacionSAT: previousMotive ?? FieldValue.delete() } : {}), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      logActivityBatch(failure, db, { event: rejected ? "FACTURAMA_CANCELACION_FALLIDA" : "FACTURAMA_CANCELACION_INCIERTA", rootId, actorUid: uid, actorRole: "superadmin", referenceId: solicitudId, referenceFolio: sol.folio || null, referenceType: "solicitud", description: rejected ? `Facturama no aceptó la cancelación de ${clean(sol.folio || solicitudId, 80)}.` : `No se confirmó si la cancelación de ${clean(sol.folio || solicitudId, 80)} llegó a Facturama; PAY0 verificará su estado.` });
      await failure.commit();
      throw error;
    }
    const externalStatus = clean(result?.Status || result?.status, 32).toUpperCase();
    const terminal = isConfirmedFacturamaCancellation(externalStatus);
    const outcome = db.batch();
    outcome.set(invRef, { cancellationStatus: externalStatus || "REQUESTED", cancellationMotive: motive, cancellationUuidReplacement: replacement || null, cancellationRequestedAt: FieldValue.serverTimestamp(), cancellationRequestedBy: uid, cancellationResponse: clean(result?.Message || result?.message, 500) || null, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    outcome.set(solSnap.ref, { facturamaCancellationStatus: externalStatus || "REQUESTED", motivoCancelacionSAT: motive, uuidCfdiSustituido: inv.uuid || sol.facturaUuid || null, uuidCfdiSustituto: replacement || null, ...(terminal ? { status: "CANCELADA" } : {}), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    logActivityBatch(outcome, db, { event: terminal ? "FACTURAMA_CANCELACION_CONFIRMADA" : "FACTURAMA_CANCELACION_SOLICITADA", rootId, actorUid: uid, actorRole: "superadmin", referenceId: solicitudId, referenceFolio: sol.folio || null, referenceType: "solicitud", description: `Cancelación de ${clean(sol.folio || solicitudId, 80)} en Facturama: ${externalStatus || "REQUESTED"}. Motivo SAT ${motive}.` });
    await outcome.commit();
    return { ok: true, status: externalStatus || "REQUESTED", terminal, uuid: inv.uuid || sol.facturaUuid || null, message: clean(result?.Message || result?.message, 500) || null };
}

// This is an explicit, auditable status refresh. It does not request a second
// cancellation and uses the SAT-status endpoint with the CFDI's own UUID/RFCs.
async function refreshFacturamaCancellationCore(rootId: string, solicitudId: string, uid: string) {
    const solSnap = await db.doc(`solicitudes/${solicitudId}`).get();
    if (!solSnap.exists) throw new HttpsError("not-found", "Solicitud no encontrada.");
    const sol: any = solSnap.data() || {};
    if (clean(sol.rootId, 128) !== rootId) throw new HttpsError("permission-denied", "Solicitud fuera de alcance.");
    const invoiceId = clean(sol.facturamaInvoiceId, 128);
    await assertPay0Issuer({ db, rootId, companyId: clean(sol.companyId || sol.empresaId, 128) });
    if (sol.despachoId !== PAY0_DISPATCH_ID) throw new HttpsError("failed-precondition", "La Solicitud no pertenece al despacho PAY0.");
    const invSnap = invoiceId ? await db.doc(`facturamaInvoices/${invoiceId}`).get() : null;
    const inv: any = invSnap?.data() || {};
    if (invSnap?.exists && (inv.rootId !== rootId || inv.companyId !== (sol.companyId || sol.empresaId) || inv.sourceSolicitudId !== solicitudId)) throw new HttpsError("failed-precondition", "CFDI fuera del emisor de la Solicitud.");
    // The cancellation path also heals legacy records that were issued before
    // metadata extraction existed, so Solicitudes never remains at S/F.
    let metadata = { serie: null as string | null, folio: null as string | null, uuid: null as string | null, fecha: null as string | null, display: null as string | null };
    if (inv.facturamaCfdiId && (!clean(sol.facturaDisplay, 128) || !clean(sol.facturaFecha, 64))) {
      try {
        const xmlResult = await requestFacturama(PRODUCTION_BASE_URL, `/api/Cfdi/xml/issuedLite/${encodeURIComponent(clean(inv.facturamaCfdiId, 256))}`);
        metadata = issuedCfdiMetadata(Buffer.from(clean(xmlResult?.Content, 20_000_000), "base64"));
        if (metadata.folio || metadata.uuid) {
          const metadataPatch = { facturaSerie: metadata.serie, facturaFolio: metadata.folio, facturaDisplay: metadata.display, numFactura: metadata.display, facturaFecha: metadata.fecha, facturaMetadataSource: "FACTURAMA_XML_RECONCILED", facturaMetadataUpdatedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() };
          await Promise.all([
            solSnap.ref.set({ ...metadataPatch, ...(metadata.uuid ? { facturaUuid: metadata.uuid, uuidCfdi: metadata.uuid } : {}) }, { merge: true }),
            invSnap?.exists ? invSnap.ref.set({ ...metadataPatch, ...(metadata.uuid ? { uuid: metadata.uuid } : {}) }, { merge: true }) : Promise.resolve(),
          ]);
        }
      } catch { /* Status verification remains available even if XML recovery fails. */ }
    }
    const uuid = clean(metadata.uuid || sol.facturaUuid || sol.uuidCfdi || inv.uuid, 64).toUpperCase();
    const issuerSnap = sol.companyId ? await db.doc(`companies/${sol.companyId}`).get() : null;
    const issuerRfc = clean(issuerSnap?.data()?.rfc, 13).toUpperCase();
    const receiverRfc = clean(inv?.receiver?.rfc || sol.clienteRfc || sol.clientRfc, 13).toUpperCase();
    const total = Number(inv?.totals?.total || inv?.total || sol.facturaTotal || sol.monto);
    if (!uuid || !issuerRfc || !receiverRfc || !Number.isFinite(total) || total <= 0) {
      throw new HttpsError("failed-precondition", "Faltan UUID, RFC emisor, RFC receptor o total para consultar el estado SAT.");
    }
    const query = new URLSearchParams({ uuid, issuerRfc, receiverRfc, total: total.toFixed(2) });
    const result = await requestFacturama(PRODUCTION_BASE_URL, `/cfdi/status?${query.toString()}`);
    const satStatus = clean(result?.Status || result?.status, 64).toUpperCase();
    const isCanceled = satStatus === "CANCELADO" || satStatus === "CANCELED";
    const applications = isCanceled ? await db.collection("pagoAplicaciones").where("rootId", "==", rootId).where("solicitudId", "==", solicitudId).get() : null;
    const appliedPayments = applications?.docs.filter(row => clean(row.data().status, 32).toUpperCase() === "APLICADA").length ?? 0;
    const reviewRequired = isCanceled && cancellationNeedsPaymentReview(sol, appliedPayments);
    const requestedAt = inv.cancellationRequestedAt?.toMillis?.() ?? 0;
    const stillPending = !isCanceled && requestedAt > 0 && Date.now() - requestedAt < PENDING_WINDOW_MS;
    const expired = !isCanceled && requestedAt > 0 && !stillPending;
    let receiptUploadId = clean(inv.cancellationReceiptUploadId, 128) || null;
    let receiptError: string | null = null;
    if (isCanceled && !receiptUploadId && inv.facturamaCfdiId) {
      try {
        const receipt = await requestFacturama(PRODUCTION_BASE_URL, `/api/Acuse/pdf/issuedLite/${encodeURIComponent(clean(inv.facturamaCfdiId, 256))}`);
        const receiptBuffer = Buffer.from(clean(receipt?.Content, 20_000_000), "base64");
        if (!receiptBuffer.length) throw new Error("Facturama no devolvio el acuse PDF.");
        const saved = await saveIssuedDocument({ rootId, solicitud: { ...sol, facturaDisplay: metadata.display || sol.facturaDisplay }, solicitudId, uid, invoiceId, environment: "PRODUCTION", type: "ACUSE_CANCELACION_CFDI", contentType: "application/pdf", extension: "pdf", buffer: receiptBuffer,
          // With payment complements the solicitud holds several acuses; the invoice's must not replace theirs.
          ...((await listFacturamaReps(db, rootId, solicitudId)).length ? { variant: { key: "FACTURA_ORIGINAL", label: "FACTURA" } } : {}) });
        receiptUploadId = saved.uploadId;
      } catch (error: any) {
        receiptError = clean(error?.message || error, 500) || "No se pudo descargar el acuse de cancelacion.";
      }
    }
    const patch = {
      // Vigente only means the SAT has not closed it yet: an open request stays
      // pending, or nothing would keep following it.
      facturamaCancellationStatus: stillPending ? "PENDING" : expired ? "SIN_CONFIRMAR" : satStatus || "UNKNOWN",
      // The key that reports a SAT rejection is unverified: keep the names to read it from a real response.
      facturamaCancellationResponseKeys: result && typeof result === "object" ? Object.keys(result).slice(0, 20) : [],
      facturamaCancellationSatStatus: satStatus || "UNKNOWN",
      facturamaCancellationIsCancelable: clean(result?.IsCancelable || result?.isCancelable, 180) || null,
      facturamaCancellationCheckedAt: FieldValue.serverTimestamp(),
      facturamaCancellationCheckedBy: uid,
      ...(receiptUploadId ? { cancellationReceiptUploadId: receiptUploadId, cancellationReceiptStatus: "ACTIVE", cancellationReceiptDownloadedAt: FieldValue.serverTimestamp() } : {}),
      ...(receiptError ? { cancellationReceiptStatus: "PENDING_RETRY", cancellationReceiptError: receiptError } : {}),
      ...(reviewRequired ? { facturamaCancellationReviewRequired: true } : isCanceled ? { status: "CANCELADA", sustitucionStatus: "CANCELADA_SAT" } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    };
    await Promise.all([
      solSnap.ref.set(patch, { merge: true }),
      invSnap?.exists ? invSnap.ref.set({ ...(isCanceled ? { cancellationStatus: "CANCELED" } : {}), cancellationSatStatus: satStatus || "UNKNOWN", cancellationCheckedAt: FieldValue.serverTimestamp(), cancellationCheckedBy: uid, ...(receiptUploadId ? { cancellationReceiptUploadId: receiptUploadId, cancellationReceiptStatus: "ACTIVE", cancellationReceiptDownloadedAt: FieldValue.serverTimestamp() } : {}), ...(receiptError ? { cancellationReceiptStatus: "PENDING_RETRY", cancellationReceiptError: receiptError } : {}), updatedAt: FieldValue.serverTimestamp() }, { merge: true }) : Promise.resolve(),
    ]);
    if (isCanceled && !["CANCELADA", "CANCELADO"].includes(clean(sol.status, 32).toUpperCase()) && sol.facturamaCancellationReviewRequired !== true) {
      const audit = db.batch();
      logActivityBatch(audit, db, { event: reviewRequired ? "FACTURAMA_CANCELACION_REQUIERE_REVISION" : "FACTURAMA_CANCELACION_CONFIRMADA", rootId, actorUid: uid, actorRole: uid === "system" ? "system" : "superadmin", referenceId: solicitudId, referenceFolio: sol.folio || null, referenceType: "solicitud", amount: Number(sol.totalAbonado || 0), description: reviewRequired ? `El SAT canceló ${clean(sol.folio || solicitudId, 80)}, pero tiene abonos por ${Number(sol.totalAbonado || 0)}: requiere revisión.` : `El SAT confirmó la cancelación de ${clean(sol.folio || solicitudId, 80)}.` });
      await audit.commit();
    }
    return { ok: true, solicitudId, status: satStatus || "UNKNOWN", isCancelable: clean(result?.IsCancelable || result?.isCancelable, 180) || null, terminal: isCanceled && !reviewRequired };
}

export const refreshFacturamaProductionCancellationStatus = onCall(
  { region: "us-central1", timeoutSeconds: 45, memory: "256MiB", secrets: [USERNAME, PASSWORD] },
  async request => {
    const uid = requireAuth(request); const user = await getMyUser(uid);
    assertAuthorized(request.auth, user, { allowedRoles: ["superadmin"] });
    const rootId = clean(user?.rootId || uid, 128);
    const solicitudId = clean(request.data?.solicitudId, 128);
    if (!solicitudId) throw new HttpsError("invalid-argument", "solicitudId requerido.");
    return refreshFacturamaCancellationCore(rootId, solicitudId, uid);
  },
);

// Nobody has to keep the Solicitudes screen open: open cancellations and missing
// acuses are followed here for 30 days, using the same status query.
export const checkFacturamaCancellations = onSchedule(
  { schedule: "0 */6 * * *", timeZone: "America/Mexico_City", region: "us-central1", timeoutSeconds: 300, memory: "256MiB", secrets: [USERNAME, PASSWORD], retryCount: 0, maxInstances: 1, concurrency: 1 },
  async () => {
    const since = Timestamp.fromMillis(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const invoices = await db.collection("facturamaInvoices").where("cancellationRequestedAt", ">=", since).limit(100).get();
    for (const row of invoices.docs) {
      const invoice = row.data();
      const closed = clean(invoice.cancellationReceiptStatus, 32) === "ACTIVE" && isConfirmedFacturamaCancellation(invoice.cancellationStatus);
      if (closed || clean(invoice.cancellationStatus, 32).toUpperCase() === "REQUEST_FAILED") continue;
      try { await refreshFacturamaCancellationCore(clean(invoice.rootId, 128), clean(invoice.sourceSolicitudId, 128), "system"); }
      catch (error: any) { console.error("FACTURAMA_CANCELLATION_CHECK_FAILED", row.id, clean(error?.message || error, 200)); }
    }
  },
);

function base64(value: unknown, label: string, maxBytes = 256_000): string {
  const normalized = clean(value, Math.ceil(maxBytes * 1.5)).replace(/\s/g, "");
  if (!normalized || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    throw new HttpsError("invalid-argument", `${label} inválido.`);
  }
  const buffer = Buffer.from(normalized, "base64");
  if (!buffer.length || buffer.length > maxBytes) throw new HttpsError("invalid-argument", `${label} fuera de tamaño permitido.`);
  return normalized;
}

async function scopedOwnIssuer(request: any) {
  const uid = requireAuth(request); const user = await getMyUser(uid);
  assertAuthorized(request.auth, user, { allowedRoles: ["superadmin"] });
  const rootId = clean(user?.rootId || uid, 128); const companyId = clean(request.data?.companyId, 128);
  if (!companyId) throw new HttpsError("invalid-argument", "companyId requerido.");
  const { company } = await assertPay0Issuer({ db, rootId, companyId, requireCsd: false });
  const rfc = clean(company.rfc, 13).toUpperCase();
  if (!/^[A-Z&Ñ]{3,4}\d{6}[A-Z0-9]{3}$/.test(rfc)) throw new HttpsError("failed-precondition", "El emisor no tiene RFC válido.");
  return { uid, user, rootId, companyId, company, rfc };
}

export const getFacturamaProductionCsdStatus = onCall(
  { region: "us-central1", timeoutSeconds: 30, memory: "256MiB", secrets: [USERNAME, PASSWORD] },
  async request => {
    const issuer = await scopedOwnIssuer(request);
    const records = await requestFacturama(PRODUCTION_BASE_URL, "/api-lite/csds");
    const found = Array.isArray(records) ? records.find((item: any) => clean(item?.Rfc || item?.rfc, 13).toUpperCase() === issuer.rfc) : null;
    // Facturama's raw response can include the key. Never return or persist it.
    return {
      ok: true, companyId: issuer.companyId, rfc: issuer.rfc, registered: Boolean(found),
      expirationDate: found?.CsdExpirationDate || found?.csdExpirationDate || null,
      uploadedAt: found?.UploadDate || found?.uploadDate || null,
    };
  },
);

export const registerFacturamaProductionCsd = onCall(
  { region: "us-central1", timeoutSeconds: 60, memory: "256MiB", secrets: [USERNAME, PASSWORD] },
  async request => {
    const issuer = await scopedOwnIssuer(request);
    const certificate = base64(request.data?.certificateBase64, "Certificado");
    const privateKey = base64(request.data?.privateKeyBase64, "Llave privada");
    const privateKeyPassword = String(request.data?.privateKeyPassword || "");
    if (!privateKeyPassword || privateKeyPassword.length > 256) throw new HttpsError("invalid-argument", "Contraseña de llave inválida.");
    await requestFacturama(PRODUCTION_BASE_URL, "/api-lite/csds", {
      method: "POST",
      body: JSON.stringify({ Rfc: issuer.rfc, Certificate: certificate, PrivateKey: privateKey, PrivateKeyPassword: privateKeyPassword }),
    });
    // Deliberately do not write the files, Base64 or password anywhere. Only
    // non-sensitive audit metadata is saved for the issuer's operational status.
    await db.doc(`facturamaIssuerConfigs/${issuer.companyId}`).set({
      rootId: issuer.rootId, companyId: issuer.companyId, csdRegistrationStatus: "REGISTERED_API_MULTIISSUER",
      csdRfc: issuer.rfc, csdRegisteredAt: FieldValue.serverTimestamp(), csdRegisteredBy: issuer.uid,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return { ok: true, companyId: issuer.companyId, rfc: issuer.rfc, registered: true };
  },
);


// ---------------------------------------------------------------------------------------------------------------------
// Cancellation of an invoice that has payment complements. The process runs on its own: the complements first, the invoice
// only when every complement is effectively cancelled, the receipts go to the client as they are obtained, and whatever the
// SAT has not confirmed after 72 hours is requested again and reported to the internal group.
// ---------------------------------------------------------------------------------------------------------------------

const SAT_STATUS_URL = "https://consultaqr.facturaelectronica.sat.gob.mx/ConsultaCFDIService.svc";

// The public SAT status service (the one behind the QR code). Read-only.
async function satIsCancelled(input: { uuid: string; issuerRfc: string; receiverRfc: string; total: number }): Promise<boolean> {
  if (!input.uuid || !input.issuerRfc || !input.receiverRfc) return false;
  const expression = `?re=${input.issuerRfc}&rr=${input.receiverRfc}&tt=${input.total.toFixed(6)}&id=${input.uuid}`;
  const body = `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tem="http://tempuri.org/"><soapenv:Body><tem:Consulta><tem:expresionImpresa><![CDATA[${expression}]]></tem:expresionImpresa></tem:Consulta></soapenv:Body></soapenv:Envelope>`;
  const response = await fetch(SAT_STATUS_URL, { method: "POST", headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: "http://tempuri.org/IConsultaCFDIService/Consulta" }, body });
  if (!response.ok) return false;
  const xml = await response.text();
  return /<a:Estado>Cancelado<\/a:Estado>/i.test(xml);
}

type PortsInput = {
  uid: string; actorRole: string; rootId: string; solicitudId: string; sol: any; motive: string; replacement: string;
  onOriginal: (result: any) => void;
};

function cancellationPorts(input: PortsInput): ProcessPorts {
  const { rootId, solicitudId, sol } = input;
  const cancelCfdi = (cfdiId: string, motive: string) => requestFacturama(PRODUCTION_BASE_URL, `/api-lite/cfdis/${encodeURIComponent(cfdiId)}?${new URLSearchParams({ motive }).toString()}`, { method: "DELETE" });
  const invoiceRef = () => db.doc(`facturamaInvoices/${clean(sol.facturamaInvoiceId, 128)}`);
  let issuerRfc = "", receiverRfc = "";
  const rfcs = async () => {
    if (!issuerRfc) {
      const [company, client] = await Promise.all([
        sol.companyId || sol.empresaId ? db.doc(`companies/${clean(sol.companyId || sol.empresaId, 128)}`).get() : null,
        sol.clienteId || sol.clientId ? db.doc(`clients/${clean(sol.clienteId || sol.clientId, 128)}`).get() : null,
      ]);
      issuerRfc = clean(company?.data()?.rfc, 13).toUpperCase();
      receiverRfc = clean(client?.data()?.rfc || sol.clienteRfc || sol.clientRfc, 13).toUpperCase();
    }
    return { issuerRfc, receiverRfc };
  };
  return {
    nowMs: () => Date.now(),
    reps: () => listFacturamaReps(db, rootId, solicitudId),
    repSatCancelled: async (rep: FacturamaRep) => satIsCancelled({ uuid: rep.uuid, ...(await rfcs()), total: 0 }).catch(() => false),
    requestRepCancel: rep => requestOneRepCancellation({ db, rootId, solicitudId, solicitudFolio: sol.folio || null, actorUid: input.uid, actorRole: input.actorRole, rep, cancelCfdi }),
    markRepCancelled: rep => markRepCancelled(db, rep),
    saveRepAcuse: async (rep: FacturamaRep): Promise<boolean> => {
      try {
        const receipt = await requestFacturama(PRODUCTION_BASE_URL, `/api/Acuse/pdf/issuedLite/${encodeURIComponent(rep.cfdiId)}`);
        const buffer = Buffer.from(clean(receipt?.Content, 20_000_000), "base64");
        if (!buffer.length) throw new Error("Facturama no devolvio el acuse PDF.");
        // The upload goes to the client by itself (ACUSE_CANCELACION delivery); one file per complement, so it is never sent twice.
        const saved = await saveIssuedDocument({ rootId, solicitud: sol, solicitudId, uid: input.uid, invoiceId: rep.jobId, environment: "PRODUCTION", type: "ACUSE_CANCELACION_CFDI",
          contentType: "application/pdf", extension: "pdf", buffer, variant: { key: `REP:${rep.requestId}`, label: `COMPLEMENTO-${rep.installment}` } });
        await db.doc(`paymentComplementJobs/${rep.jobId}`).set({ repCancellationReceiptUploadId: saved.uploadId, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        return true;
      } catch (error: any) {
        console.error("REP_CANCELLATION_ACUSE_PENDING", rep.jobId, clean(error?.message || error, 200));
        return false;
      }
    },
    original: async () => {
      const inv: any = (await invoiceRef().get()).data() || {};
      if (isConfirmedFacturamaCancellation(inv.cancellationStatus)) return { state: "CANCELED" as const, requestedAtMs: 0 };
      const requestedAtMs = inv.cancellationRequestedAt?.toMillis?.() ?? 0;
      return requestedAtMs ? { state: "REQUESTED" as const, requestedAtMs } : { state: "NOT_REQUESTED" as const, requestedAtMs: 0 };
    },
    requestOriginal: async () => {
      const result = await cancelInvoiceCore({ uid: input.uid, actorRole: input.actorRole, rootId, solicitudId, motive: input.motive, replacement: input.replacement, confirmRep: true });
      input.onOriginal(result);
      if (input.motive === "01" && input.replacement) {
        const replacementId = clean((await db.doc(`solicitudes/${solicitudId}`).get()).data()?.cancellationProcess?.replacementSolicitudId, 128);
        if (replacementId) await db.doc(`solicitudes/${replacementId}`).set({ replacementCancellationStatus: result.status, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      }
    },
    alert: async ({ kind, installment, attempt }) => {
      const clientId = clean(sol.clienteId || sol.clientId, 128);
      if (!clientId) return;
      const clientName = clean(sol.clienteNombre || sol.clientName, 120);
      await queueAutomaticClientDelivery({
        rootId, sourceType: "AVISO_GRUPO_INTERNO", sourceId: `${solicitudId}:cancel:${kind}:${installment ?? 0}:${attempt}`, clienteId: clientId, clienteNombre: clientName || null,
        caption: "", textBody: alertText({ kind, clientName, folio: clean(sol.facturaDisplay || sol.folio, 80), installment }), notes: "Aviso interno: cancelación sin confirmar en 72 horas.",
      }).catch(error => console.error("REP_CANCELLATION_ALERT_FAILED", solicitudId, clean(error?.message || error, 200)));
    },
  };
}

// Every 30 minutes: keeps each open cancellation process moving. A pass that finds nothing new changes nothing.
export const advanceFacturamaCancellations = onSchedule(
  { schedule: "*/30 * * * *", timeZone: "America/Mexico_City", region: "us-central1", timeoutSeconds: 300, memory: "256MiB", secrets: [USERNAME, PASSWORD], retryCount: 0, maxInstances: 1, concurrency: 1 },
  async () => {
    const open = await db.collection("solicitudes").where("cancellationProcess.active", "==", true).limit(50).get();
    for (const row of open.docs) {
      const sol: any = row.data();
      const process = sol.cancellationProcess || {};
      try {
        const rootId = clean(sol.rootId, 128);
        const summary = await advanceCancellation(cancellationPorts({ uid: clean(process.startedBy, 128) || "system", actorRole: "system", rootId, solicitudId: row.id, sol, motive: clean(process.motive, 2), replacement: clean(process.uuidReplacement, 64), onOriginal: () => undefined }));
        if (summary.phase === "DONE") await row.ref.set({ cancellationProcess: { active: false, completedAt: FieldValue.serverTimestamp() }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      } catch (error: any) {
        console.error("FACTURAMA_CANCELLATION_PROCESS_FAILED", row.id, clean(error?.message || error, 200));
      }
    }
  },
);
