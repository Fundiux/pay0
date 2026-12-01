import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import { createHash } from "node:crypto";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { commissionAccountActor } from "./userDestinations";
import { authorizeCommissionAccountRead } from "./accountReadAuthorization";
import { normalizePersonalCommissionAccount } from "./personalAccounts";
import { internalMethodTipo } from "./internalBeneficiaryDomain";
import { evaluateIqLink, isPostedCommissionPayment } from "./domain";
import { hasExactPersonalCommissionIqLink } from "./postedClientAllocationPreview";
import { decryptCommissionInstrument, encryptCommissionInstrument, fingerprintCommissionInstrument } from "./instrumentEncryption";
import { defineSecret } from "firebase-functions/params";
import { disableInternalAccount, enableAccountInAllClients } from "./internalBeneficiaries";
const ACCOUNT_KEY = defineSecret("COMMISSION_ACCOUNT_ENCRYPTION_KEY");

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();
const cleanId = (value: unknown) => {
  const id = String(value || "").trim();
  if (!id || id.length > 128 || id.includes("/")) throw new HttpsError("invalid-argument", "Identificador inválido.");
  return id;
};
/**
 * Read-only endpoint for personal commission accounts.
 * Returns masked account identifiers only. Never use a client-provided rootId.
 */
export const listPersonalCommissionAccounts = onCall({ cors: true }, async request => {
  const actor = await commissionAccountActor(request);
  const ownerUid = request.data?.ownerUid ? cleanId(request.data.ownerUid) : actor.uid;
  const purpose = request.data?.purpose === "CLIENT_COSTS" ? "CLIENT_COSTS" : "SELF_PROFILE";
  const ownerSnap = await db.doc(`users/${ownerUid}`).get();
  const ownerData = ownerSnap.data() || {};
  try {
    authorizeCommissionAccountRead(
      { uid: actor.uid, rootId: actor.rootId, role: actor.role as "superadmin" | "admin" | "operador", active: true },
      { uid: ownerUid, rootId: String(ownerData.rootId || ownerUid), active: ownerSnap.exists && ownerData.isActive !== false && ownerData.active !== false && ownerData.isDeleted !== true && ownerData.disabled !== true },
      purpose,
    );
  } catch {
    throw new HttpsError("permission-denied", "No tienes autorización para consultar estas cuentas.");
  }
  const clientId = purpose === "CLIENT_COSTS" ? cleanId(request.data?.clientId) : null;
  let clientIqId = "";
  let sourceDespachoId = "";
  if (clientId) {
    const client = await db.doc(`clients/${clientId}`).get();
    if (!client.exists || client.data()?.rootId !== actor.rootId) {
      throw new HttpsError("permission-denied", "Cliente fuera de alcance.");
    }
    clientIqId = String(client.data()?.iqLink?.clientId || client.data()?.iqClientId || "");
    // A link is never shown as usable for Costos unless its IQ origin matches
    // the immutable posted payment selected as reference by the operator.
    const referenceId = typeof request.data?.paymentId === "string" ? request.data.paymentId.trim() : "";
    if (referenceId) {
      const paymentId = cleanId(referenceId);
      const payment = (await db.doc(`pagos/${paymentId}`).get()).data();
      if (!payment || payment.rootId !== actor.rootId ||
          String(payment.clienteId || payment.clientId || "") !== clientId ||
          !isPostedCommissionPayment(payment)) {
        throw new HttpsError("failed-precondition", "El pago de referencia no está contabilizado para este cliente.");
      }
      const financialSnapshotId = cleanId(payment.financialSnapshotId);
      const financialSnapshot = (await db.doc(`paymentFinancialSnapshots/${financialSnapshotId}`).get()).data();
      if (!financialSnapshot || financialSnapshot.rootId !== actor.rootId ||
          financialSnapshot.pagoId !== paymentId || financialSnapshot.clienteId !== clientId ||
          String(financialSnapshot.currency || payment.moneda || "MXN").toUpperCase() !== "MXN") {
        throw new HttpsError("failed-precondition", "El snapshot del pago de referencia no corresponde a MXN.");
      }
      sourceDespachoId = String(financialSnapshot.despachoId || "");
    }
  }
  const snapshot = await db.collection("personalCommissionAccounts")
    .where("rootId", "==", actor.rootId).where("ownerUid", "==", ownerUid).limit(50).get();
  const now = Date.now();
  const accounts = await Promise.all(snapshot.docs.map(async doc => {
    const data = doc.data();
    const linkId = clientId ? createHash("sha256").update(JSON.stringify([actor.rootId, clientId, ownerUid, doc.id])).digest("hex") : null;
    const link = linkId ? (await db.doc(`personalCommissionIqLinks/${linkId}`).get()).data() : null;
    const freshness = evaluateIqLink({
      status: link?.iqLinkStatus, verifiedAtMs: link?.verifiedAt?.toMillis?.() || 0,
      nowMs: now, maxAgeMs: 86400000,
      storedLast4: link?.last4, currentLast4: data.last4,
    });
    const valid = Boolean(clientId && sourceDespachoId && freshness.ready &&
      hasExactPersonalCommissionIqLink({
        rootId: actor.rootId, clientId, ownerUid, accountId: doc.id,
        clientIqId, despachoId: sourceDespachoId, account: data, link,
      }));
    return {
      id: doc.id, bankName: String(data.bankName || ""), beneficiaryName: String(data.beneficiaryName || ""),
      instrumentType: data.instrumentType === "CARD" ? "CARD" : "CLABE",
      instrumentNumber: "••" + String(data.last4 || "").slice(-4),
      active: data.active === true, iqLinkStatus: clientId ? (valid ? "VERIFIED" : "PENDING") : "BY_CLIENT",
    };
  }));
  return { ok: true, ownerUid, accounts };
});

/** Self-service account registration. New accounts remain PENDING until IQ verification. */
export const createPersonalCommissionAccount = onCall({ cors: true, secrets: [ACCOUNT_KEY], timeoutSeconds: 300 }, async request => {
  const actor = await commissionAccountActor(request);
  const ownerSnap = await db.doc(`users/${actor.uid}`).get();
  const owner = ownerSnap.data() || {};
  try {
    authorizeCommissionAccountRead(
      { uid: actor.uid, rootId: actor.rootId, role: actor.role as "superadmin" | "admin" | "operador", active: true },
      { uid: actor.uid, rootId: String(owner.rootId || actor.uid), active: ownerSnap.exists && owner.isActive !== false && owner.active !== false && owner.isDeleted !== true && owner.disabled !== true },
      "SELF_PROFILE",
    );
  } catch {
    throw new HttpsError("permission-denied", "No tienes permiso para registrar cuentas.");
  }
  let account: ReturnType<typeof normalizePersonalCommissionAccount>;
  try {
    account = normalizePersonalCommissionAccount({
      ownerUid: actor.uid, rootId: actor.rootId,
      bankName: request.data?.bankName, bankCode: request.data?.bankCode, beneficiaryName: request.data?.beneficiaryName,
      instrumentType: request.data?.instrumentType, instrumentNumber: request.data?.instrumentNumber,
    });
  } catch (error: any) {
    throw new HttpsError("invalid-argument", String(error?.message || "Cuenta inválida."));
  }
  const methodTipo = internalMethodTipo({ methodTipo: request.data?.methodTipo, instrumentType: account.instrumentType });
  const keyBase64 = ACCOUNT_KEY.value();
  if (!keyBase64) throw new HttpsError("failed-precondition", "Cifrado de cuentas no configurado.");
  const collection = db.collection("personalCommissionAccounts");
  const fingerprint = fingerprintCommissionInstrument({ number: account.instrumentNumber, instrumentType: account.instrumentType, rootId: actor.rootId, ownerUid: actor.uid, keyBase64 });
  const accountRef = collection.doc(fingerprint);
  const encryptedInstrument = encryptCommissionInstrument({ number: account.instrumentNumber, rootId: actor.rootId, ownerUid: actor.uid, accountId: accountRef.id, keyBase64, keyVersion: "v1" });
  const last4 = account.instrumentNumber.slice(-4);
  await db.runTransaction(async tx => {
    const existing = await tx.get(collection.where("rootId", "==", actor.rootId).where("ownerUid", "==", actor.uid).limit(50));
    // Read the deterministic document as well as the owner query so a concurrent
    // registration cannot silently reuse the same account identifier.
    const exact = await tx.get(accountRef);
    // Capturing it again re-enables it and completes the clients that were left pending.
    if (exact.exists) {
      tx.update(accountRef, { active: true, beneficiaryName: account.beneficiaryName, methodTipo, updatedAt: FieldValue.serverTimestamp() });
      tx.create(db.collection("commissionAuditEvents").doc(), { rootId: actor.rootId, ownerUid: actor.uid, actorUid: actor.uid, event: "PERSONAL_COMMISSION_ACCOUNT_REENABLED", accountId: accountRef.id, createdAt: FieldValue.serverTimestamp() });
      return;
    }
    if (existing.size >= 50) throw new HttpsError("resource-exhausted", "Límite de 50 cuentas.");
    if (existing.docs.some(doc => doc.id === fingerprint)) {
      throw new HttpsError("already-exists", "Esta cuenta ya está registrada.");
    }
    tx.create(accountRef, { methodTipo, ownerUid: account.ownerUid, rootId: account.rootId, bankName: account.bankName, beneficiaryName: account.beneficiaryName, bankCode: account.bankCode, instrumentType: account.instrumentType, active: true, iqLinkStatus: "PENDING", encryptedInstrument, instrumentFingerprint: fingerprint, last4, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    tx.create(db.collection("commissionAuditEvents").doc(), { rootId: actor.rootId, ownerUid: actor.uid, actorUid: actor.uid, event: "PERSONAL_COMMISSION_ACCOUNT_CREATED", accountId: accountRef.id, createdAt: FieldValue.serverTimestamp() });
  });
  const enablement = await enableAccountInAllClients(accountRef.id, keyBase64);
  return { ok: true, accountId: accountRef.id, iqLinkStatus: "PENDING", ...enablement };
});

/** Revoke a personal destination without deleting historical payout references. */
export const deactivatePersonalCommissionAccount = onCall({ cors: true }, async request => {
  const actor = await commissionAccountActor(request);
  const accountId = cleanId(request.data?.accountId);
  const ref = db.doc(`personalCommissionAccounts/${accountId}`);
  const result = await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const account = snap.data();
    if (!account || account.rootId !== actor.rootId || account.ownerUid !== actor.uid) {
      throw new HttpsError("permission-denied", "Cuenta fuera de alcance.");
    }
    if (account.active === false) return { ok: true, idempotent: true };
    tx.update(ref, { active: false, iqLinkStatus: "STALE", updatedAt: FieldValue.serverTimestamp(), deactivatedBy: actor.uid });
    tx.create(db.collection("commissionAuditEvents").doc(), { rootId: actor.rootId, ownerUid: actor.uid, actorUid: actor.uid, event: "PERSONAL_COMMISSION_ACCOUNT_DEACTIVATED", accountId, createdAt: FieldValue.serverTimestamp() });
    return { ok: true, idempotent: false };
  });
  await disableInternalAccount(accountId);
  return result;
});

/** Authenticated, audited full-number read for the owner or the same-root superadmin in Client Costs.
 * Numbers remain encrypted at rest; only the intended profile/costs UI receives the plaintext.
 * Batch mode avoids one Firebase callable round-trip per account.
 */
export const revealPersonalCommissionAccountNumber = onCall({ cors: true, secrets: [ACCOUNT_KEY] }, async request => {
  const actor = await commissionAccountActor(request);
  const bulk = Array.isArray(request.data?.accountIds);
  const ids: string[] = bulk ? request.data.accountIds.map((value: unknown) => cleanId(value)) : [cleanId(request.data?.accountId)];
  if (!ids.length || ids.length > 50 || new Set(ids).size !== ids.length) {
    throw new HttpsError("invalid-argument", "Selecciona de una a 50 cuentas distintas.");
  }
  const purpose = request.data?.purpose === "CLIENT_COSTS" ? "CLIENT_COSTS" : "SELF_PROFILE";
  const ownerUid = purpose === "CLIENT_COSTS" ? cleanId(request.data?.ownerUid) : actor.uid;
  if (purpose === "CLIENT_COSTS") {
    if (actor.role !== "superadmin") {
      throw new HttpsError("permission-denied", "Solo el superadmin consulta cuentas de otros titulares.");
    }
    const clientId = cleanId(request.data?.clientId);
    const client = await db.doc(`clients/${clientId}`).get();
    if (!client.exists || client.data()?.rootId !== actor.rootId ||
        client.data()?.active === false || client.data()?.isDeleted === true) {
      throw new HttpsError("permission-denied", "Cliente fuera de alcance.");
    }
  }
  const ownerSnap = await db.doc(`users/${ownerUid}`).get();
  const owner = ownerSnap.data() || {};
  try {
    authorizeCommissionAccountRead(
      { uid: actor.uid, rootId: actor.rootId, role: actor.role as "superadmin" | "admin" | "operador", active: true },
      { uid: ownerUid, rootId: String(owner.rootId || ownerUid),
        active: ownerSnap.exists && owner.active !== false && owner.isActive !== false &&
          owner.isDeleted !== true && owner.deleted !== true && !owner.deletedAt && owner.disabled !== true },
      purpose,
    );
  } catch {
    throw new HttpsError("permission-denied", "No tienes autorización para consultar estas cuentas.");
  }
  const snapshots = await Promise.all(ids.map(accountId => db.doc(`personalCommissionAccounts/${accountId}`).get()));
  for (const snapshot of snapshots) {
    const account = snapshot.data();
    if (!account || account.rootId !== actor.rootId || account.ownerUid !== ownerUid) {
      throw new HttpsError("permission-denied", "Cuenta fuera del alcance del titular.");
    }
  }
  const keyBase64 = ACCOUNT_KEY.value();
  if (!keyBase64) throw new HttpsError("failed-precondition", "Clave de cifrado de cuentas no configurada.");
  const accounts = snapshots.map(snapshot => {
    const account = snapshot.data()!;
    let number: string;
    try {
      number = decryptCommissionInstrument({
        encrypted: account.encryptedInstrument, rootId: actor.rootId,
        ownerUid, accountId: snapshot.id, keyBase64,
      });
      const valid = account.instrumentType === "CLABE" ? /^\d{18}$/.test(number) :
        account.instrumentType === "CARD" && /^\d{15,19}$/.test(number);
      if (!valid || number.slice(-4) !== account.last4) throw new Error("Mismatch");
    } catch (error) {
      // Log a category only. Never log the number, cryptographic key or encrypted payload.
      const cause = error instanceof Error ? error.message : "";
      console.warn("COMMISSION_BANK_DETAIL_DECRYPT_FAILED", {
        reason: /unable to authenticate|Unsupported state/i.test(cause) ? "AUTH_TAG" :
          /key|32 bytes|Invalid key/i.test(cause) ? "KEY" :
          /Mismatch/.test(cause) ? "ACCOUNT_VALIDATION" : "ENVELOPE",
      });
      throw new HttpsError("failed-precondition", "No se pudo validar el instrumento bancario guardado.");
    }
    return { accountId: snapshot.id, instrumentType: account.instrumentType, instrumentNumber: number };
  });
  await db.collection("commissionAuditEvents").add({
    rootId: actor.rootId, ownerUid, actorUid: actor.uid,
    accountIds: ids, count: accounts.length, purpose,
    event: "PERSONAL_COMMISSION_ACCOUNT_REVEALED",
    createdAt: FieldValue.serverTimestamp(),
  });
  return bulk ? { ok: true, accounts } : { ok: true, ...accounts[0] };
});
