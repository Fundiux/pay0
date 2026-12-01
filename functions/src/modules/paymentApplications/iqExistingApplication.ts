import { db } from "../sharedCallables/helpers";

/**
 * An application that already exists in IQ for the same deposit, invoice and exact amount (someone applied it by hand, or
 * a previous attempt landed). Sending it again would be refused or duplicated, so the dispatcher links to it instead.
 */
export type ExistingIqApplication = { kind: "ONE"; id: string } | { kind: "NONE" } | { kind: "AMBIGUOUS" };

type Row = Record<string, unknown>;
const clean = (value: unknown) => String(value ?? "").trim();
const cents = (value: unknown) => Math.round(Number(value) * 100);
const norm = (value: unknown) => clean(value).normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").toUpperCase();

/** Pure selection over the rows IQ returned for the deposit. Cancelled, rejected or pending rows never count. */
export function selectExistingIqApplication(rows: unknown, target: { depositId: string; invoiceId: string; amount: number }): ExistingIqApplication {
  const found = (Array.isArray(rows) ? rows : []).filter((row: Row) =>
    clean(row?.deposit_id) === target.depositId && clean(row?.invoice_id) === target.invoiceId &&
    cents(row?.sum) === cents(target.amount) && norm(row?.operation_status) === "EN OPERACION" && /^\d+$/.test(clean(row?.id)));
  const ids = Array.from(new Set(found.map((row: Row) => clean(row.id))));
  return ids.length === 1 ? { kind: "ONE", id: ids[0] } : ids.length === 0 ? { kind: "NONE" } : { kind: "AMBIGUOUS" };
}

/** Reads IQ's applications of the deposit (read-only). Any failure is "NONE": the caller keeps its normal failure. */
export async function lookupExistingIqApplication(input: {
  apiOrigin: string; bearerToken: string; depositId: string; invoiceId: string; amount: number;
}): Promise<ExistingIqApplication> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const url = new URL("/payment_applications", input.apiOrigin);
    url.searchParams.set("limit", "100");
    url.searchParams.set("filter[deposit_id]", input.depositId);
    const response = await fetch(url, { method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${input.bearerToken}` }, signal: controller.signal });
    if (!response.ok) return { kind: "NONE" };
    return selectExistingIqApplication(await response.json().catch(() => []), input);
  } catch {
    return { kind: "NONE" };
  } finally {
    clearTimeout(timer);
  }
}

/** True when another PAY0 application already carries this IQ application, so it must not be linked a second time. */
export async function iqApplicationAlreadyLinked(iqApplicationId: string): Promise<boolean> {
  const rows = await db.collection("pagoAplicaciones").where("iqApplicationId", "==", iqApplicationId).limit(1).get();
  return !rows.empty;
}
