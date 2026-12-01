// A commission agent's account is blocked by its NUMBER, for every client and beneficiary that uses it, including ordinary
// beneficiaries registered before the agent. Its dispersion receipts never reach a client's chat. Cash has no account:
// those receipts are the client's (owner decision 2026-12-01).
import { createHash } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { ACCOUNT_BLOCKS } from "./domain";

const clean = (value: unknown) => String(value ?? "").trim();

/** Full CLABE or card number of a payment method or dispersion; "" when it has none. */
export function accountNumberOf(record: Record<string, any> | null | undefined): string {
  for (const value of [record?.clabe, record?.cardNumber, record?.numeroTarjeta, record?.tarjeta]) {
    const digits = clean(value).replace(/\D/g, "");
    if (digits.length >= 10) return digits;
  }
  return "";
}

export const accountKeyOf = (number: string) => createHash("sha256").update(number).digest("hex");
export const accountBlockId = (rootId: string, accountKey: string) => `${rootId}__${accountKey}`;

/**
 * True when the receipt must not reach the client: the dispersion's account (its own or its payment method's) belongs to a
 * commission agent, or it is a transfer or card payment whose account cannot be read.
 */
export async function isCommissionAccountDispersion(db: Firestore, read: (ref: any) => Promise<any>,
  dispersion: Record<string, any>, method: Record<string, any> | null | undefined): Promise<boolean> {
  const rootId = clean(dispersion.rootId);
  const numbers = [...new Set([accountNumberOf(dispersion), accountNumberOf(method)].filter(Boolean))];
  if (!numbers.length) return ["CLABE", "TARJETA"].includes(clean(dispersion.destinationKind || method?.destinationKind).toUpperCase());
  if (!rootId || rootId.includes("/")) return true;
  for (const number of numbers) {
    if ((await read(db.doc(`${ACCOUNT_BLOCKS}/${accountBlockId(rootId, accountKeyOf(number))}`))).exists) return true;
  }
  return false;
}
