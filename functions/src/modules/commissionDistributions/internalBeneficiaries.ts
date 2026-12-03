/**
 * A user's own accounts ("Beneficiarios" in Mi cuenta) exist as ordinary beneficiaries in every client of that user,
 * so folios, IQ linking and IQ creation run exactly as for any beneficiary. They carry `internalAccount`, which keeps
 * their dispersion receipts inside (owner decision 2026-12-01). The encrypted personal registry stays the source.
 */
import * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import { createHash } from "node:crypto";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { defineSecret } from "firebase-functions/params";
import { buildCanonicalFolio, nextSequenceTx } from "../sequences/service";
import { isMergedClient } from "../clients/mergeDomain";
import { logActivityTx } from "../../utils/logActivity";
import { decryptCommissionInstrument } from "./instrumentEncryption";
import { beneficiaryNameKey, pickTargetBeneficiary } from "../beneficiaries/beneficiaryGrouping";
import { clientBelongsToUser, internalMethodId, internalMethodTipo, CLIENT_OWNER_FIELDS } from "./internalBeneficiaryDomain";

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();
const ACCOUNT_KEY = defineSecret("COMMISSION_ACCOUNT_ENCRYPTION_KEY");
const text = (value: unknown) => String(value ?? "").trim();
const sha1 = (value: string) => createHash("sha1").update(value).digest("hex");

type Account = { id: string; data: Record<string, any>; number: string };
export type EnableOutcome = "ENABLED" | "SKIPPED_CLIENT" | "NO_CLIENT_NUMBER";

function decrypt(id: string, data: Record<string, any>, keyBase64: string): Account {
  const number = decryptCommissionInstrument({ encrypted: data.encryptedInstrument, rootId: text(data.rootId), ownerUid: text(data.ownerUid), accountId: id, keyBase64 });
  return { id, data, number };
}

const clientUsable = (client: Record<string, any>, rootId: string) =>
  text(client.rootId) === rootId && client.active !== false && client.isActive !== false && client.isDeleted !== true && !isMergedClient(client);

/** Idempotent: the method id is the same one Beneficiarios would use for this account in this client. */
async function enableInClient(account: Account, clientId: string, owner: Record<string, any>): Promise<EnableOutcome> {
  const ownerUid = text(account.data.ownerUid), rootId = text(account.data.rootId);
  const isCard = account.data.instrumentType === "CARD";
  const methodRef = db.doc(`clientBeneficiaryMethods/${internalMethodId(clientId, account.data.instrumentType, account.number)}`);
  return db.runTransaction(async tx => {
    const [clientSnap, methodSnap, accountSnap] = await Promise.all([
      tx.get(db.doc(`clients/${clientId}`)), tx.get(methodRef), tx.get(db.doc(`personalCommissionAccounts/${account.id}`)),
    ]);
    const client = clientSnap.data() || {};
    if (accountSnap.data()?.active !== true || !clientUsable(client, rootId) || !clientBelongsToUser(client, ownerUid, owner.role)) return "SKIPPED_CLIENT";
    const marks = { internalAccount: true, internalOwnerUid: ownerUid, internalAccountId: account.id };
    if (methodSnap.exists) {
      // The account was already a beneficiary of this client: it becomes internal and keeps its own history.
      const method = methodSnap.data() || {};
      const reactivate = method.internalDisabled === true;
      if (method.internalAccount === true && method.internalAccountId === account.id && !reactivate) return "ENABLED";
      tx.update(methodRef, { ...marks, ...(reactivate ? { active: true, internalDisabled: FieldValue.delete() } : {}), updatedAt: FieldValue.serverTimestamp() });
      if (reactivate) tx.set(db.doc(`clientBeneficiaries/${text(method.beneficiaryId)}`), { active: true, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return "ENABLED";
    }
    const clientNumber = Number(client.clientNumber ?? client.numeroCliente ?? client.sequenceNumber ?? 0);
    const userNumber = Number(owner.userNumber ?? owner.numeroUsuario ?? owner.sequenceNumber ?? 0);
    if (!(clientNumber > 0) || !(userNumber > 0)) return "NO_CLIENT_NUMBER";
    const nombre = text(account.data.beneficiaryName).replace(/\s+/g, " ").toUpperCase();
    // One person in one client is one beneficiary: the account joins the client's beneficiary with that name (the oldest one),
    // and only when there is none a new one is made, with an id from client and name so two captures at once converge.
    const sameClient = await tx.get(db.collection("clientBeneficiaries").where("clientId", "==", clientId));
    const reusable = pickTargetBeneficiary(sameClient.docs.filter(doc => doc.data().active !== false && beneficiaryNameKey(doc.data().nombre) === beneficiaryNameKey(nombre))
      .map(doc => ({ id: doc.id, clientId, nombre: text(doc.data().nombre), number: Number(doc.data().beneficiaryNumber ?? doc.data().sequenceNumber ?? 0), createdMs: doc.data().createdAt?.toMillis?.() ?? 0 })));
    const beneficiaryRef = db.doc(`clientBeneficiaries/${reusable ? reusable.id : `cbi_${sha1(`${clientId}|${beneficiaryNameKey(nombre)}`)}`}`);
    const beneficiarySnap = await tx.get(beneficiaryRef);
    const adminId = text(client.adminId) || ownerUid;
    const operadorId = text(client.operadorId || client.managedByUserId) || null;
    const username = text(owner.username || owner.displayName || owner.email || ownerUid);
    const sequence = beneficiarySnap.exists ? null : await nextSequenceTx({ db, tx, rootId, scope: "beneficiaries", scopeKey: `cliente_${clientId}__usuario_${ownerUid}` });
    const beneficiaryFolio = sequence ? buildCanonicalFolio("B", sequence.sequenceNumber, [{ label: "C", value: clientNumber }, { label: "U", value: userNumber }]) : text(beneficiarySnap.data()?.beneficiaryFolio);
    const beneficiaryNumber = sequence ? sequence.sequenceNumber : Number(beneficiarySnap.data()?.beneficiaryNumber || 0);
    const common = { rootId, adminId, operadorId, actorUid: ownerUid, createdBy: ownerUid, updatedBy: ownerUid, accessSource: "INTERNAL_ACCOUNT", clientId, clienteId: clientId, ...marks, active: true };
    // A card switched off when its last account went away comes back with its own folio instead of hiding the new account.
    if (beneficiarySnap.exists) tx.update(beneficiaryRef, { methodCount: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp(), ...(beneficiarySnap.data()?.active === false ? { active: true } : {}) });
    if (sequence) {
      tx.create(beneficiaryRef, { ...common, nombre, nombreNormalizado: nombre, beneficiaryNumber, numeroBeneficiario: beneficiaryNumber, sequenceNumber: beneficiaryNumber,
        beneficiaryFolio, folio: beneficiaryFolio, sequenceScope: `beneficiaries:${rootId}:C${clientNumber}:U${userNumber}`, sequenceCounterPath: sequence.counterPath,
        createdUsername: username, methodCount: 1, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    }
    tx.create(methodRef, { ...common, beneficiaryId: beneficiaryRef.id, beneficiarioId: beneficiaryRef.id, beneficiaryFolio, beneficiaryNumber, numeroBeneficiario: beneficiaryNumber,
      tipo: internalMethodTipo(account.data), destinationKind: isCard ? "TARJETA" : "CLABE", bankCode: text(account.data.bankCode), bankName: text(account.data.bankName).toUpperCase(),
      clabe: isCard ? null : account.number, cardNumber: isCard ? account.number : null, last4: account.number.slice(-4),
      masked: `${"*".repeat(account.number.length - 4)}${account.number.slice(-4)}`, dedupeKey: `${isCard ? "CARD" : "CLABE"}|${account.number}`,
      iqLinkStatus: "PENDING", iqBeneficiaryId: null, iqAccountId: null, iqLastSyncedAt: null, iqLastError: null,
      createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    logActivityTx(tx, db, { event: "BENEFICIARIO_CREADO", rootId, adminId, actorUid: ownerUid, actorUsername: username, actorRole: text(owner.role), entityType: "CLIENT", entityId: clientId,
      relatedEntityType: "beneficiary", relatedEntityId: beneficiaryRef.id, referenceId: methodRef.id, referenceFolio: beneficiaryFolio, referenceType: "beneficiary",
      description: `Beneficiario ${beneficiaryFolio} (cuenta interna) habilitado: ${nombre}.`, createdBy: ownerUid, extra: { operadorId } });
    return "ENABLED";
  });
}

/** The beneficiary this account is in a client. Commissions pay it directly. */
export const internalMethodQuery = (clientId: string, accountId: string) =>
  db.collection("clientBeneficiaryMethods").where("clientId", "==", clientId).where("internalAccountId", "==", accountId).limit(2);

/** Only turns off the copies this registry created; an account the client already had stays, still marked internal. */
async function disableCopies(copies: FirebaseFirestore.QueryDocumentSnapshot[]) {
  for (const copy of copies) {
    if (copy.data().accessSource !== "INTERNAL_ACCOUNT" || copy.data().active === false) continue;
    const batch = db.batch();
    batch.update(copy.ref, { active: false, internalDisabled: true, updatedAt: FieldValue.serverTimestamp() });
    // The beneficiary may hold other accounts of the same person: it is only switched off when none is left active.
    const siblings = (await db.collection("clientBeneficiaryMethods").where("beneficiaryId", "==", text(copy.data().beneficiaryId)).get()).docs;
    if (!siblings.some(item => item.id !== copy.id && item.data().active !== false)) batch.set(db.doc(`clientBeneficiaries/${text(copy.data().beneficiaryId)}`), { active: false, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    await batch.commit();
  }
}

const copiesOfAccount = async (accountId: string) => (await db.collection("clientBeneficiaryMethods").where("internalAccountId", "==", accountId).get()).docs;

export async function disableInternalAccount(accountId: string) {
  await disableCopies(await copiesOfAccount(accountId));
}

export async function enableAccountInAllClients(accountId: string, keyBase64: string) {
  const snap = await db.doc(`personalCommissionAccounts/${accountId}`).get();
  const data = snap.data();
  if (!data || data.active !== true) return { totalClients: 0, enabledClients: 0, pendingClients: 0 };
  const account = decrypt(accountId, data, keyBase64);
  const ownerUid = text(data.ownerUid), rootId = text(data.rootId);
  const owner = (await db.doc(`users/${ownerUid}`).get()).data() || {};
  const queries = await Promise.all(CLIENT_OWNER_FIELDS.map(field => db.collection("clients").where(field, "==", ownerUid).get()));
  const clients = new Map(queries.flatMap(query => query.docs).filter(doc => clientUsable(doc.data(), rootId) && clientBelongsToUser(doc.data(), ownerUid, owner.role)).map(doc => [doc.id, doc.data()]));
  let enabledClients = 0, pendingClients = 0;
  for (const clientId of clients.keys()) {
    try {
      const outcome = await enableInClient(account, clientId, owner);
      if (outcome === "ENABLED") enabledClients += 1;
      else pendingClients += 1;
    } catch (error) {
      pendingClients += 1;
      console.error("INTERNAL_BENEFICIARY_ENABLE_FAILED", clientId, text(error instanceof Error ? error.message : error).replace(/\d{5,}/g, "[REDACTED]").slice(0, 150));
    }
  }
  return { totalClients: clients.size, enabledClients, pendingClients };
}

// A new client, or one that changes hands, gets its users' accounts and loses those of users who no longer have it.
export const syncInternalBeneficiariesOnClient = onDocumentWritten({ document: "clients/{clientId}", region: "us-central1", retry: false, maxInstances: 5, timeoutSeconds: 300, memory: "256MiB", secrets: [ACCOUNT_KEY] }, async event => {
  const after = event.data?.after?.data(), before = event.data?.before?.data();
  if (!after) return;
  const relevant = [...CLIENT_OWNER_FIELDS, "rootId", "active", "isActive", "isDeleted", "clientNumber", "mergedInto"] as const;
  if (before && relevant.every(field => JSON.stringify(before[field] ?? null) === JSON.stringify(after[field] ?? null))) return;
  const clientId = event.params.clientId, rootId = text(after.rootId);
  const owners = [...new Set(CLIENT_OWNER_FIELDS.map(field => text(after[field])).filter(Boolean))];
  const existing = (await db.collection("clientBeneficiaryMethods").where("clientId", "==", clientId).get()).docs.filter(doc => doc.data().internalAccount === true);
  const users = new Map<string, Record<string, any>>();
  const userOf = async (uid: string) => {
    if (!users.has(uid)) users.set(uid, (await db.doc(`users/${uid}`).get()).data() || {});
    return users.get(uid)!;
  };
  const lost: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  for (const doc of existing) {
    const uid = text(doc.data().internalOwnerUid);
    if (!clientBelongsToUser(after, uid, (await userOf(uid)).role)) lost.push(doc);
  }
  await disableCopies(lost);
  if (!clientUsable(after, rootId)) return;
  for (const ownerUid of owners) {
    const owner = await userOf(ownerUid);
    if (!clientBelongsToUser(after, ownerUid, owner.role)) continue;
    const accounts = await db.collection("personalCommissionAccounts").where("rootId", "==", rootId).where("ownerUid", "==", ownerUid).limit(50).get();
    for (const doc of accounts.docs) {
      if (doc.data().active === true) await enableInClient(decrypt(doc.id, doc.data(), ACCOUNT_KEY.value()), clientId, owner);
    }
  }
});
