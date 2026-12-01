import { createHash } from "node:crypto";

const text = (value: unknown) => String(value ?? "").trim();

export const CLIENT_OWNER_FIELDS = ["adminId", "operadorId", "managedByUserId", "createdBy"] as const;

/**
 * The user's clients, by the same fields that list a user's clients: an operator's are the ones they operate or manage,
 * anyone else's are the ones they own. managedByUserId defaults to whoever captured the client, so it only counts for an
 * operator. A client without an owner belongs to whoever created it.
 */
export function clientBelongsToUser(client: Record<string, unknown>, uid: string, role: unknown): boolean {
  if (!uid) return false;
  if (text(role).toLowerCase() === "operador") return text(client.operadorId) === uid || text(client.managedByUserId) === uid;
  const owner = text(client.adminId);
  return owner ? owner === uid : text(client.createdBy) === uid;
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
