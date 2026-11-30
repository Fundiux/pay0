import { createHash } from "node:crypto";
import { FieldValue, type Firestore, type DocumentSnapshot } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { requireClientOperationalAccess } from "../clientDelegations/access";
import { isMergedClient, mergedIntoOf, resolveCanonicalClientId } from "../clients/mergeDomain";
import { getReceiptActorCorrectionState } from "./receiptLearning";
import { dayMexico } from "../paymentApplications/complementPolicy";
import { resolveReceiptOperationType } from "./receiptOperationType";
import { selectReceiptIdentity, matchReceiptIdentity, normalizeReceiptReference, normalizeReceiptName, receiptAliasAllowed, receiptCurrency, receiptRegistrationReasons, verifiedReceiptDate, type ReceiptCatalogItem, type ReceiptSignals } from "./receiptIdentificationDomain";

type Actor = { uid: string; rootId: string; role: "superadmin" | "admin" | "operador" };
const clean = (value: unknown) => String(value ?? "").trim();
export type ReceiptIdentificationResult = {
  id: string; status: "READY" | "REQUIRES_REVIEW" | "REGISTERED";
  reasons: string[]; evidence: { client: string[]; company: string[] };
  createPayload: Record<string, any> | null; pagoId: string | null;
  receiptPending?: boolean;
  uploadDateFallback?: string;
  resolvedOperationTypeKey?: string;
  verifiedMatches?: { client: ReceiptIdentityOption | null; company: ReceiptIdentityOption | null };
  candidates?: { client: ReceiptIdentityOption[]; company: ReceiptIdentityOption[] };
};
type ReceiptIdentityOption = { id: string; name: string; despachoId?: string; evidence: string[]
};

async function allowedCompany(db: Firestore, actor: Actor, company: ReceiptCatalogItem) {
  if (company.rootId !== actor.rootId || !company.despachoId || company.active === false) return false;
  const dispatch = await db.doc(`despachos/${company.despachoId}`).get();
  if (!dispatch.exists || dispatch.get("active") === false || (dispatch.get("rootId") && dispatch.get("rootId") !== actor.rootId)) return false;
  if (actor.role === "superadmin") return true;
  const direct = await db.doc(`userCompanyAccess/${actor.uid}/companies/${company.id}`).get();
  if (direct.exists && direct.get("active") === true) return true;
  const [access, membership] = await Promise.all([
    db.doc(`userDespachoAccess/${actor.uid}/despachos/${company.despachoId}`).get(),
    db.doc(`dispatchCompanyAccess/${company.despachoId}/companies/${company.id}`).get(),
  ]);
  return access.get("active") === true && membership.get("active") === true;
}

/** Called only with bytes and parsed signals obtained by the server parser. */
export async function identifyParsedReceipt(input: { db: Firestore; actor: Actor; receipt: ReceiptSignals; contentSha256: string; operationTypeKey?: string; analysisId?: string; readerVersion?: string; semanticReceipt?: Record<string, unknown>; selectedClientId?: string; selectedCompanyId?: string; correctionVersion?: number; uploadedAt?: Date }): Promise<ReceiptIdentificationResult> {
  const { db, actor, receipt, uploadedAt = new Date() } = input;
  const bankDate = verifiedReceiptDate(receipt);
  const operationResolution = await resolveReceiptOperationType({ db, rootId: actor.rootId, operationTypeKey: input.operationTypeKey });
  const operationTypeKey = operationResolution.key;
  const resolvedOperation = operationTypeKey && !operationResolution.reason ? { resolvedOperationTypeKey: operationTypeKey } : {};
  const id = createHash("sha256").update([actor.rootId, actor.uid, input.contentSha256].join("|")).digest("hex");
  const ref = db.doc(`pagoReceiptIdentifications/${id}`);
  const [clients, companies] = await Promise.all([
    db.collection("clients").where("rootId", "==", actor.rootId).limit(501).get(),
    db.collection("companies").where("rootId", "==", actor.rootId).limit(501).get(),
  ]);
  const clientItems: ReceiptCatalogItem[] = clients.docs.filter(doc => !isMergedClient(doc.data())).map(doc => ({ ...doc.data(), id: doc.id }));
  const mergedTargets = new Map(clients.docs.filter(doc => isMergedClient(doc.data())).map(doc => [doc.id, mergedIntoOf(doc.data())]));
  const canonicalClientId = (value: unknown) => resolveCanonicalClientId(clean(value), { mergedInto: mergedTargets.get(clean(value)) });
  const companyItems: ReceiptCatalogItem[] = companies.docs.map(doc => ({ ...doc.data(), id: doc.id }));
  const clientSignals = { name: receipt.senderName, rfc: receipt.payerRfc, account: receipt.account };
  const companySignals = { name: receipt.beneficiaryName, rfc: receipt.beneficiaryRfc, account: receipt.destinationAccount };
  // Authorize the entire offered catalog before either matching or exposing names.
  const authorizedClients: ReceiptCatalogItem[] = [];
  for (const candidate of clientItems) {
    if (candidate.rootId !== actor.rootId || candidate.active === false || candidate.isActive === false) continue;
    try {
      await requireClientOperationalAccess({ ...actor, clientId: candidate.id, client: candidate, permission: "operatePagos" });
      authorizedClients.push(candidate);
    } catch (error: any) { if (error?.code !== "permission-denied") throw error; }
  }
  const authorizedCompanies: ReceiptCatalogItem[] = [];
  for (const candidate of companyItems) {
    if (candidate.isActive !== false && await allowedCompany(db, actor, candidate)) authorizedCompanies.push(candidate);
  }
  const aliasFor = async (party: "CLIENT" | "COMPANY", name: unknown, items: ReceiptCatalogItem[], signals: { name?: string; rfc?: string; account?: string }, selected: string) => {
    if (selected || !normalizeReceiptName(name) || matchReceiptIdentity(items, signals, { party }).status === "EXACT") return { id: selected, learned: false };
    const alias = await db.doc(`receiptIdentityAliases/${receiptAliasId(actor.rootId, party, name)}`).get();
    const target = alias.exists && alias.get("rootId") === actor.rootId && Number(alias.get("streak") || 0) >= RECEIPT_ALIAS_MIN_STREAK ? items.find(item => item.id === (party === "CLIENT" ? canonicalClientId(alias.get("targetId")) : alias.get("targetId"))) : undefined;
    return target && receiptAliasAllowed(items, target, signals, { party }) ? { id: target.id, learned: true } : { id: selected, learned: false };
  };
  const selectedClient = await aliasFor("CLIENT", receipt.senderName, authorizedClients, clientSignals, canonicalClientId(input.selectedClientId));
  const selectedCompany = await aliasFor("COMPANY", receipt.beneficiaryName, authorizedCompanies, companySignals, clean(input.selectedCompanyId));
  const clientSelection = selectReceiptIdentity(authorizedClients, clientSignals, selectedClient.id, { party: "CLIENT", ...(selectedClient.learned ? { selectionEvidence: "LEARNED_ALIAS" } : {}) });
  const companySelection = selectReceiptIdentity(authorizedCompanies, companySignals, selectedCompany.id, { party: "COMPANY", ...(selectedCompany.learned ? { selectionEvidence: "LEARNED_ALIAS" } : {}) });
  const clientMatch = clientSelection.match, companyMatch = companySelection.match;
  const client = authorizedClients.find(item => item.id === clientMatch.id);
  const company = authorizedCompanies.find(item => item.id === companyMatch.id);
  const option = (item: ReceiptCatalogItem, kind: "client" | "company"): ReceiptIdentityOption => ({
    id: item.id, name: clean(item.razonSocial || item.name || item.nombre || item.nombreComercial || item.clienteNombre || item.displayName || item.businessName || item.legalName || item.commercialName || item.companyName || item.clientName || item.alias || item.depositAlias),
    ...(kind === "company" ? { despachoId: clean(item.despachoId) } : {}),
    evidence: [...new Set(["AUTHORIZED_CATALOG_ENTRY", ...(kind === "client" && clientMatch.id === item.id ? clientMatch.evidence : kind === "company" && companyMatch.id === item.id ? companyMatch.evidence : matchReceiptIdentity([item], kind === "client" ? clientSignals : companySignals, { party: kind === "client" ? "CLIENT" : "COMPANY" }).evidence)])],
  });
  const candidates = { client: clientSelection.candidates.map(item => option(item, "client")), company: companySelection.candidates.map(item => option(item, "company")) };
  const verifiedMatches = { client: client ? option(client, "client") : null, company: company ? option(company, "company") : null };
  const evidence = { client: clientMatch.evidence, company: companyMatch.evidence };
  return db.runTransaction(async tx => {
    const existing = await tx.get(ref);
    if (input.analysisId && input.correctionVersion !== undefined) {
      const analysis = await tx.get(db.doc(`pagoReceiptAnalyses/${input.analysisId}`));
      if (!analysis.exists || analysis.get("rootId") !== actor.rootId || getReceiptActorCorrectionState(analysis.data() || {}, actor.uid).version !== input.correctionVersion) {
        throw new HttpsError("aborted", "El comprobante cambió; vuelve a validar los datos actuales.");
      }
    }
    const uploadDateFallback = bankDate ? "" : clean(existing.get("uploadDateFallback")) ||
      dayMexico(existing.get("createdAt")?.toDate() ?? uploadedAt);
    const reasons = [...receiptRegistrationReasons(receipt, operationTypeKey, uploadDateFallback), ...clientMatch.reasons.map(reason => `CLIENT_${reason}`), ...companyMatch.reasons.map(reason => `COMPANY_${reason}`)];
    if (clients.size > 500 || companies.size > 500) reasons.push("CATALOG_REQUIRES_REVIEW");
    if (operationResolution.reason && !reasons.includes(operationResolution.reason)) reasons.push(operationResolution.reason);
    if (clientMatch.id && !client) reasons.push("CLIENT_ACCESS_REQUIRES_REVIEW");
    if (companyMatch.id && !company) reasons.push("COMPANY_ACCESS_REQUIRES_REVIEW");
    // A unique exact authorized identity is sufficient for pending registration;
    // reconciliation and canonical creation validations remain separate.
    const ready = reasons.length === 0 && !!client && !!company;
    const createPayload = ready ? {
      clienteId: client!.id, companyId: company!.id, despachoId: clean(company!.despachoId),
      empresaNombre: clean(company!.razonSocial || company!.name || company!.nombre), operationTypeKey,
      montoTotal: Number(receipt.amount), fechaPago: bankDate || uploadDateFallback, paymentTime: clean(receipt.time) || "12:00:00",
      paymentForm: clean(receipt.paymentForm) || "03", referencia: clean(receipt.reference), concepto: clean(receipt.concept).slice(0, 1000), moneda: receiptCurrency(receipt), notaInicial: "",
      detectedBankName: clean(receipt.bankName), detectedSenderName: clean(receipt.senderName), detectedBeneficiaryName: clean(receipt.beneficiaryName),
      detectedSourceAccount: clean(receipt.account), detectedDestinationAccount: clean(receipt.destinationAccount),
      detectedPayerRfc: clean(receipt.payerRfc), detectedBeneficiaryRfc: clean(receipt.beneficiaryRfc),
      operatorSelectedBankName: clean(company!.bankName || company!.banco), operatorSelectedAccount: clean(company!.bankClabe || company!.clabe || company!.cuenta),
      receiptIdentificationId: id,
      receiptAnalysisId: clean(input.analysisId), receiptReaderVersion: clean(input.readerVersion),
      receiptSemantic: uploadDateFallback ? { ...input.semanticReceipt, paymentDateSource: "RECEIPT_UPLOAD_DATE" } : input.semanticReceipt || null,
    } : null;
    if (existing.exists && existing.get("status") === "REGISTERED") {
      const pagoId = clean(existing.get("pagoId"));
      const pago = pagoId ? await tx.get(db.doc(`pagos/${pagoId}`)) : null;
      const recoveryIdentityReady = reasons.filter(reason => reason !== "MISSING_OPERATION_TYPE").length === 0 && !!client && !!company;
      const receiptPending = recoveryIdentityReady && existing.get("rootId") === actor.rootId && existing.get("actorUid") === actor.uid &&
        existing.get("contentSha256") === input.contentSha256 && existing.get("stage") === "REGISTERED_AWAITING_RECEIPT" &&
        pago?.get("rootId") === actor.rootId && pago?.get("createdBy") === actor.uid && pago?.get("receiptIdentificationId") === id &&
        pago?.get("clienteId") === client?.id && pago?.get("companyId") === company?.id &&
        pago?.get("operationTypeKey") === existing.get("createPayload.operationTypeKey") &&
        (!operationTypeKey || pago?.get("operationTypeKey") === operationTypeKey);
      return { ...resolvedOperation, id, status: "REGISTERED", reasons: [receiptPending ? "RECEIPT_UPLOAD_PENDING" : "DUPLICATE"], evidence,
        verifiedMatches, candidates, createPayload: null, pagoId: pagoId || null, receiptPending: !!receiptPending };
    }
    const status = ready ? "READY" : "REQUIRES_REVIEW";
    const fallback = uploadDateFallback ? { uploadDateFallback } : {};
    tx.set(ref, { ...fallback, schemaVersion: 1, rootId: actor.rootId, actorUid: actor.uid, source: "RECEIPT", contentSha256: input.contentSha256,
      status, reasons, evidence, verifiedMatches, candidates, correctionVersion: input.correctionVersion ?? 0, createPayload, stage: ready ? "IDENTIFIED" : "REQUIRES_REVIEW",
      analysisId: clean(input.analysisId) || null, readerVersion: clean(input.readerVersion) || null,
      updatedAt: FieldValue.serverTimestamp(), ...(!existing.exists ? { createdAt: FieldValue.serverTimestamp() } : {}),
      attempts: FieldValue.increment(1), metricDetected: true, metricIdentifiedAutomatically: ready, metricRequiresReview: !ready,
    }, { merge: true });
    return { ...resolvedOperation, ...fallback, id, status, reasons, evidence, verifiedMatches, candidates, createPayload, pagoId: null };
  });
}

/** Re-run against the transaction snapshot before the canonical payment write. */
export function assertReceiptCreation(snapshot: DocumentSnapshot, actor: { uid: string; rootId: string }, payload: Record<string, any>) {
  if (!snapshot.exists || snapshot.get("rootId") !== actor.rootId || snapshot.get("actorUid") !== actor.uid) throw new HttpsError("permission-denied", "Identificación de comprobante fuera de alcance.");
  if (snapshot.get("status") === "REGISTERED") throw new HttpsError("already-exists", "Comprobante ya registrado.", { code: "PAGO_RECEIPT_DUPLICATE", pagoId: snapshot.get("pagoId") || null });
  if (snapshot.get("status") !== "READY") throw new HttpsError("failed-precondition", "El comprobante requiere revisión antes de registrarlo.");
  const expected = snapshot.get("createPayload") || {};
  for (const field of ["clienteId", "companyId", "despachoId", "operationTypeKey", "fechaPago", "paymentTime", "paymentForm", "moneda", "concepto", "detectedSenderName", "detectedBeneficiaryName", "detectedSourceAccount", "detectedDestinationAccount", "detectedPayerRfc", "detectedBeneficiaryRfc"]) {
    if (clean(payload[field]) !== clean(expected[field])) throw new HttpsError("failed-precondition", "La identificación cambió; vuelve a revisar el comprobante.");
  }
  if (Math.round(Number(payload.montoTotal) * 100) !== Math.round(Number(expected.montoTotal) * 100) || normalizeReceiptReference(payload.referencia) !== normalizeReceiptReference(expected.referencia) || payload.acceptRfcMismatch === true || clean(payload.notaInicial)) throw new HttpsError("failed-precondition", "El pago no coincide con el comprobante identificado.");
}

export function receiptAliasId(rootId: string, party: "CLIENT" | "COMPANY", name: unknown) {
  return createHash("sha256").update(JSON.stringify([rootId, party, normalizeReceiptName(name)])).digest("hex");
}

/** An alias is trusted only after this many consecutive registrations to the same target. */
export const RECEIPT_ALIAS_MIN_STREAK = 2;
type AliasParty = "CLIENT" | "COMPANY";
const aliasEntries = (input: { senderName?: unknown; beneficiaryName?: unknown; clienteId: string; companyId: string }) =>
  ([["CLIENT", input.senderName, input.clienteId], ["COMPANY", input.beneficiaryName, input.companyId]] as [AliasParty, unknown, string][])
    .filter(([, name, targetId]) => !!normalizeReceiptName(name) && !!targetId);

/** Read phase of the registration transaction: current alias state, before any write. */
export async function readReceiptAliasesTx(tx: FirebaseFirestore.Transaction, db: Firestore, rootId: string, input: { senderName?: unknown; beneficiaryName?: unknown; clienteId: string; companyId: string }) {
  return Promise.all(aliasEntries(input).map(async ([party, name, targetId]) => {
    const ref = db.doc(`receiptIdentityAliases/${receiptAliasId(rootId, party, name)}`);
    const prior = await tx.get(ref);
    return { ref, party, name, targetId, prior: prior.exists && prior.get("rootId") === rootId ? prior.data() || null : null };
  }));
}

/** Learn the name-to-entity link only from a registered payment, never from OCR alone. */
export function writeReceiptAliasesTx(tx: FirebaseFirestore.Transaction, actor: { uid: string; rootId: string }, pagoId: string, reads: Awaited<ReturnType<typeof readReceiptAliasesTx>>) {
  for (const { ref, party, name, targetId, prior } of reads) {
    const same = prior?.targetId === targetId;
    const pagoIds = same ? [...(Array.isArray(prior?.pagoIds) ? prior!.pagoIds : []), pagoId].slice(-5) : [pagoId];
    tx.set(ref, {
      rootId: actor.rootId, party, name: clean(name).slice(0, 240), targetId, confirmedBy: actor.uid,
      streak: same ? Number(prior?.streak || 0) + 1 : 1, pagoIds, updatedAt: FieldValue.serverTimestamp(),
    });
  }
}

/** A cancelled or rejected payment withdraws every alias it helped to build. */
export async function retractReceiptAliasesForPago(db: Firestore, rootId: string, pagoId: string) {
  const rows = await db.collection("receiptIdentityAliases").where("pagoIds", "array-contains", pagoId).get();
  const own = rows.docs.filter(row => row.get("rootId") === rootId);
  await Promise.all(own.map(row => row.ref.delete()));
  return own.length;
}

/** A cancelled or rejected payment frees its receipt so it can be registered again, e.g. to the right client. */
export async function releaseReceiptDuplicateKeys(db: Firestore, rootId: string, pagoId: string) {
  const claims = await db.collection("pagoReceiptDedup").where("pagoId", "==", pagoId).get();
  const identifications = await db.collection("pagoReceiptIdentifications").where("pagoId", "==", pagoId).get();
  const ownClaims = claims.docs.filter(row => row.get("rootId") === rootId);
  const ownIdentifications = identifications.docs.filter(row => row.get("rootId") === rootId && row.get("status") === "REGISTERED");
  await Promise.all([
    ...ownClaims.map(row => row.ref.delete()),
    ...ownIdentifications.map(row => row.ref.set({ status: "RELEASED", releasedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true })),
  ]);
  return ownClaims.length + ownIdentifications.length;
}

/** Every writer of a CANCELADO/RECHAZADO pago calls this after its write commits; failures are logged, never thrown. */
export async function releaseReceiptForTerminalPago(db: Firestore, rootId: string, pagoId: string, source: string) {
  await retractReceiptAliasesForPago(db, rootId, pagoId).catch(error => console.error("receipt alias retraction failed", { pagoId, source, error: String(error?.message || error) }));
  await releaseReceiptDuplicateKeys(db, rootId, pagoId).catch(error => console.error("receipt duplicate release failed", { pagoId, source, error: String(error?.message || error) }));
}

export function receiptRegisteredPatch(pagoId: string) {
  return { status: "REGISTERED", stage: "REGISTERED_AWAITING_RECEIPT", pagoId, metricRegisteredAutomatically: true, registeredAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() };
}

/**
 * Keys that identify the same bank transfer whoever it was assigned to, so a receipt
 * resent weeks later (even as another file or a screenshot) is caught across clients.
 */
export function receiptCrossClientDuplicateIds(input: { rootId: string; amount: number; date: string; reference: unknown; trackingKey: unknown }): { id: string; kind: "track" | "amtref"; trackingKey: string }[] {
  const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const tracking = normalizeReceiptReference(input.trackingKey);
  const reference = normalizeReceiptReference(input.reference);
  const cents = Math.round(Number(input.amount) * 100);
  const ids: { id: string; kind: "track" | "amtref"; trackingKey: string }[] = [];
  if (tracking.length >= 8) ids.push({ id: `track_${hash([input.rootId, tracking])}`, kind: "track", trackingKey: tracking });
  if (reference.length >= 4 && input.date && Number.isSafeInteger(cents) && cents > 0) ids.push({ id: `amtref_${hash([input.rootId, cents, input.date, reference])}`, kind: "amtref", trackingKey: tracking.length >= 8 ? tracking : "" });
  return ids;
}
