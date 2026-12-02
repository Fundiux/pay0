/**
 * An application PAY0 booked against one deposit while IQ settled the same invoice with ANOTHER deposit (same client, company and
 * amount). PAY0's pago and balances stay as they are; only the IQ evidence moves: which IQ application paid the invoice and which
 * deposit it used, so the payment complement is asked for on the deposit IQ actually holds.
 */
export const IQ_PAID_OTHER_DEPOSIT = "IQ_PAID_OTHER_DEPOSIT";

type Row = Record<string, any>;
const clean = (value: unknown) => String(value ?? "").trim();
const cents = (value: unknown) => Math.round(Number(value) * 100);
const norm = (value: unknown) => clean(value).normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").toUpperCase();

/** True when IQ is known to hold the application: PAY0 executed it, or it was verified live as paid by another deposit. */
export function isIqConfirmedApplication(app: Row | undefined | null): boolean {
  if (!app) return false;
  if (app.iqApplicationStatus === "IQ_APPLIED" && app.iqActionExecuted === true) return true;
  return app.iqApplicationStatus === IQ_PAID_OTHER_DEPOSIT && Boolean(app.iqPaidVerifiedAt) &&
    /^\d{3,20}$/.test(clean(app.iqPaidDepositId)) && /^\d+$/.test(clean(app.iqApplicationId));
}

/** The deposit the complement must be looked up on: the one IQ used when it differs from the plan's. */
export function iqConfirmedDepositId(app: Row | undefined | null, plan: Row | undefined | null): string {
  if (app?.iqApplicationStatus === IQ_PAID_OTHER_DEPOSIT) return clean(app.iqPaidDepositId);
  return clean(plan?.plan?.pagoIqFolio || plan?.pagoIqFolio);
}

export type PayingIqApplication = { kind: "ONE"; applicationId: string; depositId: string } | { kind: "NONE" } | { kind: "AMBIGUOUS" };

/** Pure selection over IQ's applications of the invoice: exactly one live row of exactly the applied amount. */
export function selectPayingIqApplication(rows: unknown, target: { invoiceId: string; amount: number }): PayingIqApplication {
  const live = (Array.isArray(rows) ? rows : []).filter((row: Row) => clean(row?.invoice_id) === target.invoiceId && norm(row?.operation_status) === "EN OPERACION");
  const exact = live.filter((row: Row) => cents(row?.sum) === cents(target.amount) && /^\d+$/.test(clean(row?.id)) && /^\d{3,20}$/.test(clean(row?.deposit_id)));
  // Any other live application on the invoice (a split payment) is not this case.
  if (exact.length === 1 && live.length === 1) return { kind: "ONE", applicationId: clean(exact[0].id), depositId: clean(exact[0].deposit_id) };
  return live.length === 0 ? { kind: "NONE" } : { kind: "AMBIGUOUS" };
}

/** What a live IQ read must show before an application may be marked as paid with another deposit. */
export function evaluatePaidElsewhere(input: {
  invoice: Row | undefined; deposit: Row | undefined; paying: PayingIqApplication; amount: number; ownDepositId: string;
}): { ok: true; applicationId: string; depositId: string } | { ok: false; reason: string } {
  const { invoice, deposit, paying } = input;
  if (!invoice || norm(invoice.operation_status) !== "EN OPERACION") return { ok: false, reason: "IQ_INVOICE_NOT_ACTIVE" };
  if (cents(invoice.paid) !== cents(invoice.sum) || cents(invoice.paid) < cents(input.amount)) return { ok: false, reason: "IQ_INVOICE_NOT_FULLY_PAID" };
  if (paying.kind !== "ONE") return { ok: false, reason: paying.kind === "NONE" ? "IQ_NO_PAYING_APPLICATION" : "IQ_PAYING_APPLICATION_AMBIGUOUS" };
  if (paying.depositId === input.ownDepositId) return { ok: false, reason: "IQ_USES_OWN_DEPOSIT" };
  if (!deposit || norm(deposit.conciliation_status) !== "CONCILIADO" || norm(deposit.operation_status) !== "EN OPERACION") return { ok: false, reason: "IQ_DEPOSIT_NOT_CONCILIATED" };
  if (norm(deposit.client) !== norm(invoice.client) || norm(deposit.company) !== norm(invoice.company)) return { ok: false, reason: "IQ_DEPOSIT_OTHER_CLIENT" };
  if (cents(deposit.sum) !== cents(input.amount)) return { ok: false, reason: "IQ_DEPOSIT_AMOUNT_DIFFERS" };
  return { ok: true, applicationId: paying.applicationId, depositId: paying.depositId };
}
