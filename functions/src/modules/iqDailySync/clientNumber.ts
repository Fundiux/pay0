import type * as admin from "firebase-admin";
import { FieldValue } from "firebase-admin/firestore";

import { buildClientSequenceFields } from "../clients/service";
import { nextSequenceTx } from "../sequences/service";

/**
 * Clients brought from IQ were created without PAY0's client number, so a beneficiary (whose folio carries it) could
 * not be created for them. This gives such a client the next number of its owner, from the same counter PAY0 uses
 * when a person creates a client. A client that already has a number keeps it; a replay changes nothing.
 * Only clients that came from IQ are numbered here. Returns the client's number, or 0 when none can be given.
 */
export async function ensureIqClientNumber(db: admin.firestore.Firestore, rootId: string, clientId: string): Promise<number> {
  const ref = db.doc(`clients/${clientId}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref), client = snap.data() || {};
    const current = Number(client.clientNumber || client.numeroCliente || client.sequenceNumber || 0);
    if (current > 0) return current;
    const adminId = String(client.adminId || "").trim();
    if (!snap.exists || client.rootId !== rootId || client.source !== "IQ_IMPORT" || !adminId || client.mergedInto || client.active === false || client.isDeleted === true) return 0;
    const sequence = await nextSequenceTx({ db, tx, rootId, scope: "clients", scopeKey: adminId });
    tx.update(ref, { ...buildClientSequenceFields({ number: sequence.sequenceNumber, adminId, counterPath: sequence.counterPath }), updatedAt: FieldValue.serverTimestamp() });
    return sequence.sequenceNumber;
  });
}
