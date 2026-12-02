// Pure date rules shared by the backend and /facturacion. No imports, so the page can use it as is.
const MAX_AGE_MS = 72 * 60 * 60 * 1000;
const MEXICO_OFFSET_MS = 6 * 60 * 60 * 1000; // Mexico has no DST since 2022.

/** Today's date in Mexico, YYYY-MM-DD. */
export const mexicoToday = (now = Date.now()) => new Date(now - MEXICO_OFFSET_MS).toISOString().slice(0, 10);

/**
 * The issue date to preload for a Trostre invoice: the purchase order's date when the SAT still allows it (not future,
 * at most 72 h old, counted from noon Mexico time like the issuing rule), otherwise today with a notice.
 * The field stays editable and the server validates again when issuing.
 */
export function suggestIssueDate(ocDate: unknown, now = Date.now()): { date: string; notice: string } {
  const today = mexicoToday(now);
  const value = String(ocDate ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return { date: today, notice: "" };
  const at = Date.parse(`${value}T12:00:00-06:00`);
  if (!Number.isFinite(at) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) return { date: today, notice: "" };
  if (value === today) return { date: today, notice: "" };
  if (at > now) return { date: today, notice: `La fecha de la orden de compra (${value}) es futura: se propone la de hoy.` };
  if (now - at > MAX_AGE_MS) return { date: today, notice: `La fecha de la orden de compra (${value}) ya pasó el límite de 72 horas del SAT: se propone la de hoy.` };
  return { date: value, notice: "" };
}
