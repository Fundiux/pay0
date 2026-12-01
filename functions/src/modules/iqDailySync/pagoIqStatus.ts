import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { isIqHistoricalImport } from "../iq/historicalImportGuard";

const text = (value: unknown): string => String(value ?? "").replace(/\s+/g, " ").trim();
const firstText = (raw: Record<string, unknown>, keys: string[]): string => { for (const key of keys) { const value = text(raw[key]); if (value) return value; } return ""; };

/** The state IQ shows for a deposit, exactly as IQ writes it (the screen reads these fields for PAY0's own pagos too). */
export function iqDepositStatusFields(raw: Record<string, unknown>): { iqDepositReconciliationStatus: string; iqDepositOperationStatus: string } | null {
  const reconciliation = firstText(raw, ["conciliation_status", "conciliationStatus", "conciliacion"]);
  const operation = firstText(raw, ["operation_status", "status", "estado"]);
  return reconciliation || operation ? { iqDepositReconciliationStatus: reconciliation || operation, iqDepositOperationStatus: operation } : null;
}

export const MAX_STATUS_WRITES_PER_RUN = 300;

/** Keeps the IQ status of pagos recovered from IQ equal to what IQ shows, for the deposits read in this run. */
export async function syncImportedPagoIqStatus(db: Firestore, rootId: string, canonicalIqProfileId: string, deposits: Map<string, Record<string, unknown>>, maxWrites = MAX_STATUS_WRITES_PER_RUN): Promise<number> {
  let written = 0;
  const snap = await db.collection("pagos").where("rootId", "==", rootId).where("source", "==", "IQ_IMPORT").limit(5000).get();
  for (const doc of snap.docs) {
    if (written >= maxWrites) break;
    const data = doc.data();
    if (!isIqHistoricalImport(data) || text(data.canonicalIqProfileId) !== canonicalIqProfileId) continue;
    const deposit = deposits.get(text(data.originalIqEntityId || data.iqDepositId));
    const fields = deposit ? iqDepositStatusFields(deposit) : null;
    if (!fields || (text(data.iqDepositReconciliationStatus) === fields.iqDepositReconciliationStatus && text(data.iqDepositOperationStatus) === fields.iqDepositOperationStatus)) continue;
    await doc.ref.update({ ...fields, iqDepositStatusSyncedAt: FieldValue.serverTimestamp() });
    written++;
  }
  return written;
}
