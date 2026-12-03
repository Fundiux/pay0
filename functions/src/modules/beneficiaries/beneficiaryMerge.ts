import { FieldValue } from "firebase-admin/firestore";
import { logActivityTx } from "../../utils/logActivity";
import { planBeneficiaryMerge, type GroupBeneficiary, type GroupMethod, type MergeGroup } from "./beneficiaryGrouping";

/**
 * One-time repair: a person split over several beneficiary cards in one client goes back to one card. Never called by a
 * Function; the operator script runs it with a backup and an explicit confirmation. Idempotent: a second run finds
 * nothing to do. Methods keep their ids, so dispersions, IQ links and receipts keep resolving; the emptied cards stay,
 * switched off, pointing to the card that now holds the accounts.
 */
const text = (value: unknown) => String(value ?? "").trim();

export type MergeLoad = { beneficiaries: Array<GroupBeneficiary & { folio?: string }>; methods: Array<GroupMethod & Record<string, unknown>> };

export async function loadMergeInputs(db: FirebaseFirestore.Firestore): Promise<MergeLoad> {
  const beneficiaries = (await db.collection("clientBeneficiaries").get()).docs.map(doc => {
    const x = doc.data();
    return { id: doc.id, clientId: text(x.clientId || x.clienteId), nombre: text(x.nombre), number: Number(x.beneficiaryNumber ?? x.sequenceNumber ?? 0), createdMs: x.createdAt?.toMillis?.() ?? 0, rfc: x.rfc ?? null, curp: x.curp ?? null, active: x.active !== false };
  });
  const methods = (await db.collection("clientBeneficiaryMethods").get()).docs.map(doc => ({ id: doc.id, ...(doc.data() as Record<string, unknown>) })) as MergeLoad["methods"];
  return { beneficiaries, methods };
}

export const planFromInputs = (input: MergeLoad) => planBeneficiaryMerge(input.beneficiaries, input.methods);

export type ApplyResult = "MERGED" | "NOTHING_TO_DO" | "SKIPPED_REVIEW" | "CHANGED_SINCE_PLAN";

export async function applyMergeGroup(db: FirebaseFirestore.Firestore, group: MergeGroup): Promise<ApplyResult> {
  if (group.review) return "SKIPPED_REVIEW";
  if (!group.moves.length && !group.switchOff.length) return "NOTHING_TO_DO";
  return db.runTransaction(async tx => {
    const targetRef = db.doc(`clientBeneficiaries/${group.target}`);
    const target = await tx.get(targetRef);
    const sources = await Promise.all(group.switchOff.map(id => tx.get(db.doc(`clientBeneficiaries/${id}`))));
    const methods = await Promise.all(group.moves.map(move => tx.get(db.doc(`clientBeneficiaryMethods/${move.methodId}`))));
    const t = target.data() || {};
    if (!target.exists || t.active === false || text(t.clientId || t.clienteId) !== group.clientId) return "CHANGED_SINCE_PLAN";
    // Whatever is already moved or switched off is done; anything that is no longer what the plan saw stops the group.
    const pending = group.moves.filter((move, i) => methods[i].exists && text(methods[i].data()?.beneficiaryId) === move.from);
    if (group.moves.some((move, i) => !methods[i].exists || ![move.from, group.target].includes(text(methods[i].data()?.beneficiaryId)))) return "CHANGED_SINCE_PLAN";
    const stillActive = sources.filter(doc => doc.exists && doc.data()?.active !== false);
    if (!pending.length && !stillActive.length) return "NOTHING_TO_DO";
    const movedFrom = new Map<string, number>();
    for (const move of pending) {
      tx.update(db.doc(`clientBeneficiaryMethods/${move.methodId}`), {
        beneficiaryId: group.target, beneficiarioId: group.target, beneficiaryFolio: t.beneficiaryFolio ?? null, beneficiaryNumber: t.beneficiaryNumber ?? null, numeroBeneficiario: t.beneficiaryNumber ?? null,
        mergedFromBeneficiaryId: move.from, updatedAt: FieldValue.serverTimestamp() });
      movedFrom.set(move.from, (movedFrom.get(move.from) ?? 0) + 1);
    }
    if (pending.length) tx.update(targetRef, { methodCount: FieldValue.increment(pending.length), updatedAt: FieldValue.serverTimestamp() });
    for (const source of stillActive) {
      tx.update(source.ref, { active: false, mergedIntoBeneficiaryId: group.target, methodCount: FieldValue.increment(-(movedFrom.get(source.id) ?? 0)), updatedAt: FieldValue.serverTimestamp() });
    }
    logActivityTx(tx, db, { event: "BENEFICIARIOS_UNIFICADOS", rootId: text(t.rootId), adminId: text(t.adminId) || undefined, actorUid: "SYSTEM_BENEFICIARY_MERGE", actorRole: "system", entityType: "CLIENT", entityId: group.clientId,
      relatedEntityType: "beneficiary", relatedEntityId: group.target, referenceId: group.target, referenceFolio: text(t.beneficiaryFolio) || null, referenceType: "beneficiary",
      description: `Beneficiarios de ${group.name} unificados en ${text(t.beneficiaryFolio) || "la tarjeta más antigua"}: ${pending.length} cuenta(s) movida(s), ${stillActive.length} tarjeta(s) apagada(s).`, createdBy: "SYSTEM_BENEFICIARY_MERGE" });
    return "MERGED";
  });
}
