// Each owner's notices to its internal WhatsApp group can be paused until a superadmin turns them on again. Paused notices are
// dropped, not held: a late notice is of no use and they would all arrive at once. Hugo's replies in that group are not notices.
import type { Firestore } from "firebase-admin/firestore";
import { INTERNAL_GROUPS } from "./internalGroupOwner";

export const INTERNAL_NOTICES_FIELD = "internalNoticesEnabled";
export const INTERNAL_NOTICES_PAUSED = "INTERNAL_NOTICES_PAUSED";
// Owner decision 2026-11-30: BETELL's notices stay paused until reactivated.
const PAUSED_BY_DEFAULT: ReadonlySet<string> = new Set(["lcOz4nO5DTbksM3Lbz3hJcCpCdu1"]);

export function internalNoticesEnabled(config: Record<string, any> | null | undefined, ownerAdminId: string): boolean {
  const saved = config?.[INTERNAL_NOTICES_FIELD]?.[ownerAdminId];
  return typeof saved === "boolean" ? saved : !PAUSED_BY_DEFAULT.has(ownerAdminId);
}

/** The internal group chats that must not receive notices. `read` is a plain or transactional query read. */
export async function pausedInternalChatIds(db: Firestore, read: (query: any) => Promise<any>, rootId: string, config: Record<string, any> | null | undefined): Promise<Set<string>> {
  const groups = await read(db.collection(INTERNAL_GROUPS).where("rootId", "==", rootId).limit(200));
  return new Set<string>(groups.docs
    .filter((doc: any) => !internalNoticesEnabled(config, String(doc.get("ownerAdminId") || "")))
    .map((doc: any) => String(doc.get("groupChatId") || ""))
    .filter(Boolean));
}
