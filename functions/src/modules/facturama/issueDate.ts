import { HttpsError } from "firebase-functions/v2/https";

const MAX_AGE_MS = 72 * 60 * 60 * 1000;
const MEXICO_OFFSET = "-06:00"; // Mexico has no DST since 2022.

// Validates a back-dated CFDI issue date (YYYY-MM-DD). The CFDI is dated at
// noon Mexico time so the SAT 72-hour stamping window is unambiguous, and the
// date can never be in the future.
export function trostreIssueDate(value: string, now = Date.now()): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new HttpsError("invalid-argument", "Fecha de emisión inválida.");
  const local = `${value}T12:00:00`;
  const at = Date.parse(`${local}${MEXICO_OFFSET}`);
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== new Date(Date.parse(`${value}T12:00:00Z`)).toISOString().slice(0, 10)) {
    throw new HttpsError("invalid-argument", "Fecha de emisión inválida.");
  }
  if (at > now) throw new HttpsError("failed-precondition", "La fecha de emisión no puede ser futura.");
  if (now - at > MAX_AGE_MS) throw new HttpsError("failed-precondition", "El SAT solo permite timbrar hasta 72 horas después de la fecha del CFDI; esa fecha ya venció.");
  return local;
}
