// Per-user send switch (owner decision 2026-11-30). Every user starts OFF: nothing of theirs goes to a client by WhatsApp until a
// superadmin turns the user ON. Their documents WAIT (job status WAITING_USER) and go out when the user is turned ON; only group
// replies are dropped, because a late reply makes no sense. Applied when queueing and again when Hugo claims.
// BETELL's receipt block stays on top of it and is final.
// While a user is ON, a superadmin can also limit which document types and which of the user's clients are sent. What is not
// allowed waits the same way. A user with nothing saved sends every type to every client.
import type { Firestore } from "firebase-admin/firestore";
import { isDispersionReceiptBlocked } from "./whatsappDeliveryDomain";
import { isCommissionAccountDispersion } from "../commissionAgents/accountBlock";

export const USER_SEND_FIELD = "userSendEnabled";
/** Held for a user who is OFF: outside Hugo's queue, so it never crowds out other sends. */
export const WAITING_USER_STATUS = "WAITING_USER";

const clean = (value: unknown) => String(value ?? "").trim().slice(0, 300);
const safeId = (value: string) => value !== "" && !value.includes("/");

export const USER_RULES_FIELD = "userSendRules";
/** The document types that can be picked one by one. Any other client document goes out only with "ALL". */
export const SELECTABLE_SEND_TYPES: Readonly<Record<string, string>> = {
  FACTURA: "FACTURA_PDF_XML", COMPROBANTE: "DISPERSION_COMPROBANTE", COTIZACION: "COTIZACION_PDF", CONSTANCIA_LINK: "CONSTANCIA_FIRMA_LINK",
};
export type UserSendRules = { types: "ALL" | string[]; clients: "ALL" | string[] };

/** The saved rules of a user. Nothing saved means everything; anything unreadable allows nothing. */
export function userSendRules(config: Record<string, any> | null | undefined, userId: string): UserSendRules {
  const saved = config?.[USER_RULES_FIELD]?.[userId];
  const read = (value: unknown): "ALL" | string[] => value === undefined || value === "ALL" ? "ALL" : Array.isArray(value) ? value.map(String) : [];
  return { types: read(saved?.types), clients: read(saved?.clients) };
}

const allowsType = (rules: UserSendRules, sourceType: string) =>
  rules.types === "ALL" || rules.types.some((key) => SELECTABLE_SEND_TYPES[key] === sourceType);

export type SendGateInput = { sourceType: unknown; sourceId: unknown; clienteId: unknown; internalTeam?: unknown };
export type SendGateBlock = { reason: "OWNER_RECEIPT_BLOCKED" | "COMMISSION_ACCOUNT_RECEIPT" | "USER_SEND_OFF"; waitingUserIds: string[] };

/** A user-off block holds documents; group replies and BETELL's receipts are dropped instead. */
export function holdsForUser(block: SendGateBlock | null, sourceType: unknown): boolean {
  return block?.reason === "USER_SEND_OFF" && clean(sourceType) !== "GRUPO_RESPUESTA";
}

/** Why this send must not happen, or null when it may. `read` is a plain or transactional document read. */
export async function sendGateBlock(db: Firestore, read: (ref: any) => Promise<any>, config: Record<string, any> | null | undefined, input: SendGateInput): Promise<SendGateBlock | null> {
  const sourceType = clean(input.sourceType);
  // Notices and replies to the team's own internal group never reach a client.
  if (sourceType === "AVISO_GRUPO_INTERNO" || (sourceType === "GRUPO_RESPUESTA" && input.internalTeam === true)) return null;
  const data = async (path: string, id: string) => (safeId(id) ? (await read(db.doc(`${path}/${id}`))).data() : undefined);
  const owners: string[] = [];
  // The user who owns the client picks the clients; a group reply is not a document and follows only the user's switch.
  let clientOwner = "", targetClientId = "";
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
      const method = await data("clientBeneficiaryMethods", clean(dispersion?.methodId));
      if (isDispersionReceiptBlocked(dispersion, client, method)) return { reason: "OWNER_RECEIPT_BLOCKED", waitingUserIds: [] };
      if (dispersion && await isCommissionAccountDispersion(db, read, dispersion, method)) return { reason: "COMMISSION_ACCOUNT_RECEIPT", waitingUserIds: [] };
      if (clean(dispersion?.adminId)) owners.push(clean(dispersion?.adminId));
    }
    clientOwner = clean(client?.adminId || client?.createdBy);
    targetClientId = clientId;
    owners.push(clientOwner);
  }
  const switches = config?.[USER_SEND_FIELD] || {};
  // An unknown owner is OFF.
  const off = owners.filter((owner) => {
    if (owner === "" || switches[owner] !== true) return true;
    if (sourceType === "GRUPO_RESPUESTA") return false;
    const rules = userSendRules(config, owner);
    return !allowsType(rules, sourceType) || (owner === clientOwner && rules.clients !== "ALL" && !rules.clients.includes(targetClientId));
  });
  return off.length ? { reason: "USER_SEND_OFF", waitingUserIds: [...new Set(off.filter(Boolean))] } : null;
}
