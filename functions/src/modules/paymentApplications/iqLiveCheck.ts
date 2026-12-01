import { loginIqHttpDirect, toIqAuthContext } from "../iq/iqHttpAuth";
import { db } from "../sharedCallables/helpers";
import { resolveIqAccess } from "./iqExecution";
import type { NormalizedPaymentApplicationBatch } from "./domain";
import type { PaymentApplicationActor } from "./service";

/**
 * Live IQ read made right before PAY0 books an application on a deposit recovered from IQ. A manual application in IQ can
 * happen at any moment and the daily sync lags behind it, so PAY0's copy of the balances proves nothing: apply only while
 * IQ still shows the deposit and every invoice open for at least the amount. Any failure or disagreement means review.
 */
export type IqLiveCheckResult = { ok: true } | { ok: false; reason: "IQ_LIVE_CHECK_FAILED" | "IQ_BALANCE_DIFFERS" | "SOLICITUD_WITHOUT_IQ_FOLIO" };
export type IqLiveCheck = (input: { pago: Record<string, any>; actor: PaymentApplicationActor; batch: NormalizedPaymentApplicationBatch }) => Promise<IqLiveCheckResult>;

type Json = Record<string, any>;
const clean = (value: unknown) => String(value ?? "").trim();
const cents = (value: unknown) => Math.round(Number(value) * 100);
const norm = (value: unknown) => clean(value).normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").toUpperCase();

/** The comparison itself, over an injected catalog reader so it can be tested without IQ. */
export async function compareIqCatalog(input: {
  getCatalog: (query: Record<string, string>) => Promise<Json>;
  associatedName: string; clientName: string; companyName: string; depositId: string;
  invoices: Array<{ invoiceId: string; amount: number }>;
}): Promise<IqLiveCheckResult> {
  const one = (list: unknown, name: string) => {
    const found = (Array.isArray(list) ? list : []).filter(item => norm(item?.name) === norm(name));
    return found.length === 1 ? found[0] as Json : null;
  };
  const partner = one((await input.getCatalog({})).partner, input.associatedName);
  if (!partner) return { ok: false, reason: "IQ_BALANCE_DIFFERS" };
  const client = one((await input.getCatalog({ partner_id: clean(partner.id) })).client, input.clientName);
  if (!client) return { ok: false, reason: "IQ_BALANCE_DIFFERS" };
  const company = one((await input.getCatalog({ partner_id: clean(partner.id), client_id: clean(client.id) })).company, input.companyName);
  if (!company) return { ok: false, reason: "IQ_BALANCE_DIFFERS" };
  const scope = { partner_id: clean(partner.id), client_id: clean(client.id), company_id: clean(company.id) };
  const open = await input.getCatalog(scope);
  if (!(Array.isArray(open.deposits) ? open.deposits : []).some((deposit: Json) => clean(deposit?.id) === input.depositId)) return { ok: false, reason: "IQ_BALANCE_DIFFERS" };
  let remaining = Number.POSITIVE_INFINITY;
  for (const invoice of input.invoices) {
    if (!(Array.isArray(open.invoices) ? open.invoices : []).some((row: Json) => clean(row?.id) === invoice.invoiceId)) return { ok: false, reason: "IQ_BALANCE_DIFFERS" };
    const balances = await input.getCatalog({ ...scope, deposit_id: input.depositId, invoice_id: invoice.invoiceId });
    const amount = cents(invoice.amount);
    if (cents(balances.invoice_to_pay) < amount || amount <= 0) return { ok: false, reason: "IQ_BALANCE_DIFFERS" };
    remaining = Math.min(remaining, cents(balances.deposit_balance));
  }
  const total = input.invoices.reduce((sum, invoice) => sum + cents(invoice.amount), 0);
  return remaining >= total && total > 0 ? { ok: true } : { ok: false, reason: "IQ_BALANCE_DIFFERS" };
}

async function liveCheck({ pago, actor, batch }: Parameters<IqLiveCheck>[0]): Promise<IqLiveCheckResult> {
  try {
    const invoices: Array<{ invoiceId: string; amount: number }> = [];
    for (const application of batch.applications) {
      const solicitud = (await db.doc(`solicitudes/${application.solicitudId}`).get()).data() || {};
      const invoiceId = clean(solicitud.iqId || solicitud.iqFolio);
      if (!/^\d+$/.test(invoiceId)) return { ok: false, reason: "SOLICITUD_WITHOUT_IQ_FOLIO" };
      invoices.push({ invoiceId, amount: application.montoAplicado });
    }
    const depositId = clean(pago.iqDepositId || pago.iqDepositFolio || pago.iqPagoDepositId || pago.iqPagoDepositFolio || pago.originalIqEntityId);
    if (!/^\d+$/.test(depositId)) return { ok: false, reason: "IQ_LIVE_CHECK_FAILED" };
    const access = await resolveIqAccess(actor, { movement: pago });
    const session = await loginIqHttpDirect({ apiOrigin: access.apiOrigin, credentials: { username: access.username, password: access.password } });
    const token = toIqAuthContext(session).bearerToken;
    const get = async (path: string, query: Record<string, string>) => {
      const url = new URL(path, access.apiOrigin);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 30_000);
      try {
        const response = await fetch(url, { method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${token}` }, signal: controller.signal });
        if (!response.ok) throw new Error(`IQ_HTTP_${response.status}`);
        return await response.json();
      } finally { clearTimeout(timer); }
    };
    // Names come from IQ's own deposit row, exactly as the catalog spells them.
    const rows = await get("/deposits", { limit: "5", "filter[id]": depositId });
    const deposit = (Array.isArray(rows) ? rows : []).find((row: Json) => clean(row?.id) === depositId);
    if (!deposit || norm(deposit.conciliation_status) !== "CONCILIADO" || norm(deposit.operation_status) !== "EN OPERACION") return { ok: false, reason: "IQ_BALANCE_DIFFERS" };
    return await compareIqCatalog({
      getCatalog: query => get("/payment_applications/new", query),
      associatedName: access.associatedName, clientName: clean(deposit.client), companyName: clean(deposit.company), depositId, invoices,
    });
  } catch (error) {
    console.error("IQ_LIVE_CHECK_FAILED", clean(pago.folio), String((error as Error)?.message || error).slice(0, 160));
    return { ok: false, reason: "IQ_LIVE_CHECK_FAILED" };
  }
}

let override: IqLiveCheck | null = null;
/** Emulator tests replace the IQ read; production never calls this. */
export function setIqLiveCheckForTests(check: IqLiveCheck | null) { override = check; }
export const verifyIqImportedApplication: IqLiveCheck = input => (override || liveCheck)(input);
