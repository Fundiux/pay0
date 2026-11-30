// Per-user send switch (owner decision 2026-11-30). Every user starts OFF: nothing of theirs goes to a client by WhatsApp until a
// superadmin turns the user ON. Applied when queueing and again when Hugo claims. BETELL's receipt block stays on top of it.
import type { Firestore } from "firebase-admin/firestore";
import { isDispersionReceiptBlocked } from "./whatsappDeliveryDomain";

export const USER_SEND_FIELD = "userSendEnabled";

const clean = (value: unknown) => String(value ?? "").trim().slice(0, 300);
const safeId = (value: string) => value !== "" && !value.includes("/");

export type SendGateInput = { sourceType: unknown; sourceId: unknown; clienteId: unknown; internalTeam?: unknown };
export type SendGateBlock = "OWNER_RECEIPT_BLOCKED" | "USER_SEND_OFF";

/** Why this send must not happen, or null when it may. `read` is a plain or transactional document read. */
export async function sendGateBlock(db: Firestore, read: (ref: any) => Promise<any>, config: Record<string, any> | null | undefined, input: SendGateInput): Promise<SendGateBlock | null> {
  const sourceType = clean(input.sourceType);
  // Notices and replies to the team's own internal group never reach a client.
  if (sourceType === "AVISO_GRUPO_INTERNO" || (sourceType === "GRUPO_RESPUESTA" && input.internalTeam === true)) return null;
  const data = async (path: string, id: string) => (safeId(id) ? (await read(db.doc(`${path}/${id}`))).data() : undefined);
  const owners: string[] = [];
  if (sourceType === "GRUPO_RESPUESTA") {
    // A group reply carries the user the group is assigned to.
    owners.push(clean(input.clienteId));
  } else {
    let clientId = clean(input.clienteId);
    let dispersion: Record<string, any> | undefined;
    if (sourceType === "DISPERSION_COMPROBANTE") {
      dispersion = await data("clientDispersions", clean(input.sourceId));
      clientId = clean(dispersion?.clientId || dispersion?.clienteId);
    }
    const client = await data("clients", clientId);
    if (sourceType === "DISPERSION_COMPROBANTE") {
      if (isDispersionReceiptBlocked(dispersion, client)) return "OWNER_RECEIPT_BLOCKED";
      if (clean(dispersion?.adminId)) owners.push(clean(dispersion?.adminId));
    }
    owners.push(clean(client?.adminId || client?.createdBy));
  }
  const switches = config?.[USER_SEND_FIELD] || {};
  // An unknown owner is OFF.
  return owners.every((owner) => owner !== "" && switches[owner] === true) ? null : "USER_SEND_OFF";
}
