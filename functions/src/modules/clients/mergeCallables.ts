import { FieldValue } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { assertAuthorized, getUserRole } from "../../utils/authGuard";
import { logActivityTx } from "../../utils/logActivity";
import { db, getActivityAdminId, getMyUser, requireAuth, requireRole } from "../sharedCallables/helpers";
import { MERGE_REFUSAL_MESSAGES, UNMERGE_REFUSAL_MESSAGES, mergedIntoOf, planClientMerge, planClientUnmerge } from "./mergeDomain";
import { buildDuplicateGroups, type DuplicateGroup } from "./mergeProposal";

const clean = (value: unknown) => String(value ?? "").trim();

export type MergeClientsResult = { ok: true; canonicalId: string; duplicateId: string; alreadyMerged: boolean };

// Marks `duplicateId` as merged into `canonicalId` from today on. It writes only the duplicate's mergedInto fields:
// no pago, solicitud, balance or ledger entry is moved, reversed or re-posted. Idempotent for the same pair.
export async function mergeDuplicateClient(input: { rootId: string; actorUid: string; actor: any; canonicalId: string; duplicateId: string; reason?: string }): Promise<MergeClientsResult> {
  const canonicalRef = db.doc(`clients/${input.canonicalId}`), duplicateRef = db.doc(`clients/${input.duplicateId}`);
  return db.runTransaction(async (tx) => {
    const [canonicalSnap, duplicateSnap] = await Promise.all([tx.get(canonicalRef), tx.get(duplicateRef)]);
    const duplicate = duplicateSnap.exists ? duplicateSnap.data() as Record<string, any> : null;
    if (duplicate && clean(duplicate.mergedInto) === input.canonicalId) return { ok: true as const, canonicalId: input.canonicalId, duplicateId: input.duplicateId, alreadyMerged: true };
    const plan = planClientMerge({ rootId: input.rootId, canonicalId: input.canonicalId, duplicateId: input.duplicateId, canonical: canonicalSnap.exists ? canonicalSnap.data() as Record<string, any> : null, duplicate });
    if (!plan.ok) throw new HttpsError("failed-precondition", MERGE_REFUSAL_MESSAGES[plan.refusal], { code: `CLIENT_MERGE_${plan.refusal}` });

    tx.update(duplicateRef, {
      mergedInto: input.canonicalId,
      mergedAt: FieldValue.serverTimestamp(),
      mergedBy: input.actorUid,
      mergeReason: clean(input.reason).slice(0, 300) || null,
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: input.actorUid,
    });
    tx.update(canonicalRef, { mergedDuplicateIds: FieldValue.arrayUnion(input.duplicateId), updatedAt: FieldValue.serverTimestamp(), updatedBy: input.actorUid });
    logActivityTx(tx, db, {
      event: "CLIENT_MERGED",
      rootId: input.rootId,
      adminId: getActivityAdminId(input.actor, input.actorUid, input.rootId),
      actorUid: input.actorUid,
      actorName: clean(input.actor?.email) || input.actorUid,
      actorUsername: clean(input.actor?.username),
      actorRole: clean(getUserRole(input.actor)),
      referenceId: input.duplicateId,
      referenceType: "client",
      description: `Cliente ${input.duplicateId} fusionado en ${input.canonicalId} para operaciones nuevas; el historial no se movió`,
    });
    return { ok: true as const, canonicalId: input.canonicalId, duplicateId: input.duplicateId, alreadyMerged: false };
  });
}

export const mergeDuplicateClientCallable = onCall({ cors: true, timeoutSeconds: 60, memory: "256MiB" }, async (request) => {
  const callerUid = requireAuth(request);
  const caller = await getMyUser(callerUid);
  requireRole(caller, ["superadmin"]);
  assertAuthorized(request.auth, caller, { allowedRoles: ["superadmin"], requiredModule: "clientes", requiredAction: "edit" });
  const rootId = clean((caller as any)?.rootId) || callerUid;
  const canonicalId = clean(request.data?.canonicalId), duplicateId = clean(request.data?.duplicateId);
  if (!canonicalId || !duplicateId) throw new HttpsError("invalid-argument", "canonicalId y duplicateId son requeridos.");
  return mergeDuplicateClient({ rootId, actorUid: callerUid, actor: caller, canonicalId, duplicateId, reason: request.data?.reason });
});

export type UnmergeClientResult = { ok: true; duplicateId: string; canonicalId: string; alreadyUnmerged: boolean };

// Undoes a merge: the duplicate accepts new operations again. Only the redirect fields are cleared; no pago, solicitud
// or balance is touched, because the merge did not move any. Idempotent.
export async function unmergeDuplicateClient(input: { rootId: string; actorUid: string; actor: any; duplicateId: string; reason?: string }): Promise<UnmergeClientResult> {
  const duplicateRef = db.doc(`clients/${input.duplicateId}`);
  return db.runTransaction(async (tx) => {
    const duplicateSnap = await tx.get(duplicateRef);
    const duplicate = duplicateSnap.exists ? duplicateSnap.data() as Record<string, any> : null;
    if (duplicate && clean(duplicate.rootId) === input.rootId && !mergedIntoOf(duplicate)) return { ok: true as const, duplicateId: input.duplicateId, canonicalId: "", alreadyUnmerged: true };
    const plan = planClientUnmerge({ rootId: input.rootId, duplicate });
    if (!plan.ok) throw new HttpsError("failed-precondition", UNMERGE_REFUSAL_MESSAGES[plan.refusal], { code: `CLIENT_UNMERGE_${plan.refusal}` });
    const canonicalRef = db.doc(`clients/${plan.canonicalId}`);
    const canonicalSnap = await tx.get(canonicalRef);

    tx.update(duplicateRef, {
      mergedInto: FieldValue.delete(),
      mergedAt: FieldValue.delete(),
      mergedBy: FieldValue.delete(),
      mergeReason: FieldValue.delete(),
      unmergedAt: FieldValue.serverTimestamp(),
      unmergedBy: input.actorUid,
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: input.actorUid,
    });
    if (canonicalSnap.exists) tx.update(canonicalRef, { mergedDuplicateIds: FieldValue.arrayRemove(input.duplicateId), updatedAt: FieldValue.serverTimestamp(), updatedBy: input.actorUid });
    logActivityTx(tx, db, {
      event: "CLIENT_UNMERGED",
      rootId: input.rootId,
      adminId: getActivityAdminId(input.actor, input.actorUid, input.rootId),
      actorUid: input.actorUid,
      actorName: clean(input.actor?.email) || input.actorUid,
      actorUsername: clean(input.actor?.username),
      actorRole: clean(getUserRole(input.actor)),
      referenceId: input.duplicateId,
      referenceType: "client",
      description: `Fusión del cliente ${input.duplicateId} en ${plan.canonicalId} deshecha; recibe operaciones nuevas otra vez${clean(input.reason) ? ` (${clean(input.reason).slice(0, 200)})` : ""}`,
    });
    return { ok: true as const, duplicateId: input.duplicateId, canonicalId: plan.canonicalId, alreadyUnmerged: false };
  });
}

export const unmergeDuplicateClientCallable = onCall({ cors: true, timeoutSeconds: 60, memory: "256MiB" }, async (request) => {
  const callerUid = requireAuth(request);
  const caller = await getMyUser(callerUid);
  requireRole(caller, ["superadmin"]);
  assertAuthorized(request.auth, caller, { allowedRoles: ["superadmin"], requiredModule: "clientes", requiredAction: "edit" });
  const rootId = clean((caller as any)?.rootId) || callerUid;
  const duplicateId = clean(request.data?.duplicateId);
  if (!duplicateId) throw new HttpsError("invalid-argument", "duplicateId es requerido.");
  return unmergeDuplicateClient({ rootId, actorUid: callerUid, actor: caller, duplicateId, reason: request.data?.reason });
});

const countByClient = async (collection: "pagos" | "solicitudes", rootId: string, clientId: string) => {
  const one = async (field: "clienteId" | "clientId") => (await db.collection(collection).where("rootId", "==", rootId).where(field, "==", clientId).count().get()).data().count;
  return Math.max(await one("clienteId"), await one("clientId"));
};

// Read-only: the groups of active clients that share a unique RFC, with the canonical client the owner criterion proposes.
export async function listDuplicateClientGroups(rootId: string): Promise<DuplicateGroup[]> {
  const snap = await db.collection("clients").where("rootId", "==", rootId).get();
  const clients = snap.docs.map((doc) => ({ id: doc.id, data: doc.data() as Record<string, any> }));
  const grouped = buildDuplicateGroups(clients, new Map());
  const counts = new Map<string, { solicitudes: number; pagos: number }>();
  for (const group of grouped) {
    for (const candidate of group.clients) {
      counts.set(candidate.id, { solicitudes: await countByClient("solicitudes", rootId, candidate.id), pagos: await countByClient("pagos", rootId, candidate.id) });
    }
  }
  return buildDuplicateGroups(clients, counts);
}

export type MergedClientRow = { id: string; name: string; numero: number | null; mergedInto: string; mergedIntoName: string; mergedIntoNumero: number | null };

// Read-only: the clients of the root that are merged into another one, so the merge can be undone.
export async function listMergedClients(rootId: string): Promise<MergedClientRow[]> {
  const snap = await db.collection("clients").where("rootId", "==", rootId).get();
  const byId = new Map(snap.docs.map((doc) => [doc.id, doc.data() as Record<string, any>]));
  const num = (d: Record<string, any> | undefined) => Number(d?.clientNumber || d?.numeroCliente || d?.sequenceNumber || 0) || null;
  return snap.docs
    .filter((doc) => mergedIntoOf(doc.data()))
    .map((doc) => {
      const data = doc.data() as Record<string, any>, target = byId.get(mergedIntoOf(data));
      return { id: doc.id, name: clean(data.name), numero: num(data), mergedInto: mergedIntoOf(data), mergedIntoName: clean(target?.name), mergedIntoNumero: num(target) };
    })
    .sort((a, b) => (a.numero ?? 0) - (b.numero ?? 0));
}

export const listDuplicateClientGroupsCallable = onCall({ cors: true, timeoutSeconds: 120, memory: "256MiB" }, async (request) => {
  const callerUid = requireAuth(request);
  const caller = await getMyUser(callerUid);
  requireRole(caller, ["superadmin"]);
  assertAuthorized(request.auth, caller, { allowedRoles: ["superadmin"], requiredModule: "clientes", requiredAction: "view" });
  const rootId = clean((caller as any)?.rootId) || callerUid;
  return { ok: true as const, groups: await listDuplicateClientGroups(rootId), merged: await listMergedClients(rootId) };
});
