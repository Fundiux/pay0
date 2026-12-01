import { createHash } from "node:crypto";

const text = (value: unknown) => String(value ?? "").trim();

export const CLIENT_OWNER_FIELDS = ["adminId", "operadorId", "managedByUserId"] as const;

/** The user's clients: the ones they own or operate. A client nobody is assigned to belongs to whoever created it. */
export function clientBelongsToUser(client: Record<string, unknown>, uid: string): boolean {
  if (!uid) return false;
  const assigned = CLIENT_OWNER_FIELDS.map(field => text(client[field])).filter(Boolean);
  return assigned.length ? assigned.includes(uid) : text(client.createdBy) === uid;
}

/** Same id as createClientBeneficiary, so one account can never be captured twice in a client. */
export function internalMethodId(clientId: string, instrumentType: unknown, number: string): string {
  const key = `${instrumentType === "CARD" ? "CARD" : "CLABE"}|${number}`;
  return `cbm_${createHash("sha1").update(`${clientId}|${key}`).digest("hex")}`;
}

export function internalMethodTipo(account: Record<string, unknown>): "DEBITO" | "TDC" | "AMEX" {
  const stored = text(account.methodTipo).toUpperCase();
  if (stored === "DEBITO" || stored === "TDC" || stored === "AMEX") return stored;
  return account.instrumentType === "CARD" ? "TDC" : "DEBITO";
}
