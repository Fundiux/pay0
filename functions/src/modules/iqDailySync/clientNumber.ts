import type * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";

import { logActivity } from "../../utils/logActivity";
import { buildClientSequenceFields } from "../clients/service";
import { resolveIqPay0Identity } from "../iq/iqPay0Identity";
import { P4_PLAN_GROUPS } from "../iqHistoricalImport/planner";
import { nextSequenceTx } from "../sequences/service";

/**
 * A PAY0 folio needs the client's number and its creator (createdBy gives the U#). Clients brought from IQ were
 * created without a number and with no creator, or with a system actor that is not a user. This completes both
 * (owner decision 2026-11-30): the creator is the PAY0 user of the IQ group the client came from
 * (RR -> BETELL, ELIUT -> EBASOR) and the number is the owner's next one, from the same counter PAY0 uses when a
 * person creates a client. Values that are already valid are kept; a replay changes nothing. Only clients that
 * came from IQ are touched.
 */

const text = (value: unknown) => String(value ?? "").trim();
export const MAX_IQ_CLIENT_IDENTITY_REPAIRS = 150;

const numberOf = (client: Record<string, any>) => Number(client.clientNumber || client.numeroCliente || client.sequenceNumber || 0);
const missingCreator = (client: Record<string, any>) => !text(client.createdBy) || text(client.createdBy).startsWith("system:");
const isCandidate = (client: Record<string, any>, rootId: string) =>
  client.rootId === rootId && client.source === "IQ_IMPORT" && !!text(client.adminId) && !client.mergedInto && client.active !== false && client.isDeleted !== true;

/** The creator an IQ client must have, or "" when its IQ group does not prove it is its current owner. Pure. */
export function iqClientCreator(client: Record<string, any>): string {
  const groupId = text(client.canonicalIqGroupId), group = P4_PLAN_GROUPS[groupId];
  const identity = group ? resolveIqPay0Identity({ canonicalIqGroupId: groupId, canonicalIqProfileId: group.canonicalIqProfileId }) : null;
  return identity && identity.pay0UserId === text(client.adminId) ? identity.pay0UserId : "";
}

/** Completes number and creator of one client. Returns its number, or 0 when it has none and none can be given. */
export async function ensureIqClientIdentity(db: admin.firestore.Firestore, rootId: string, clientId: string): Promise<number> {
  const ref = db.doc(`clients/${clientId}`);
  const outcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref), client = snap.data() || {};
    const current = numberOf(client);
    if (!snap.exists || !isCandidate(client, rootId)) return { number: current, changed: null };
    const creator = missingCreator(client) ? iqClientCreator(client) : "";
    if (current > 0 && !creator) return { number: current, changed: null };
    const patch: Record<string, unknown> = {};
    let number = current;
    if (!(current > 0)) {
      const adminId = text(client.adminId);
      const sequence = await nextSequenceTx({ db, tx, rootId, scope: "clients", scopeKey: adminId });
      number = sequence.sequenceNumber;
      Object.assign(patch, buildClientSequenceFields({ number, adminId, counterPath: sequence.counterPath }));
    }
    if (creator) Object.assign(patch, { createdBy: creator, createdByOrigin: "IQ_GROUP_OWNER", createdByPrevious: text(client.createdBy) || null });
    tx.update(ref, { ...patch, updatedAt: FieldValue.serverTimestamp() });
    return { number, changed: { adminId: text(client.adminId), name: text(client.name), creatorSet: !!creator, numberSet: !(current > 0) } };
  });
  if (outcome.changed) {
    const { adminId, name, creatorSet, numberSet } = outcome.changed;
    const done = [numberSet ? `número ${outcome.number}` : "", creatorSet ? "usuario creador" : ""].filter(Boolean).join(" y ");
    await logActivity({
      event: "CLIENT_IQ_IDENTITY_COMPLETED", rootId, adminId, actorUid: "system:iq-daily-sync", actorName: "Sincronización diaria IQ", actorRole: "system",
      referenceId: clientId, referenceType: "client", description: `Cliente traído de IQ completado (${done}): ${name}.`,
    }).catch(() => undefined);
  }
  return outcome.number;
}

/** Completes every IQ client of the root that still lacks number or creator, oldest first. */
export async function repairIqClientIdentities(db: admin.firestore.Firestore, rootId: string, limit = MAX_IQ_CLIENT_IDENTITY_REPAIRS): Promise<number> {
  const snap = await db.collection("clients").where("rootId", "==", rootId).where("source", "==", "IQ_IMPORT").get();
  const createdMs = (value: any) => (typeof value?.toMillis === "function" ? value.toMillis() : 0);
  const pending = snap.docs
    .filter((doc) => isCandidate(doc.data(), rootId) && (!(numberOf(doc.data()) > 0) || (missingCreator(doc.data()) && !!iqClientCreator(doc.data()))))
    .sort((a, b) => createdMs(a.get("createdAt")) - createdMs(b.get("createdAt")) || a.id.localeCompare(b.id))
    .slice(0, limit);
  for (const doc of pending) await ensureIqClientIdentity(db, rootId, doc.id);
  return pending.length;
}
