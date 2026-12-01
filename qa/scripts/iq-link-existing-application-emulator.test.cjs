// Emulator only; IQ is a fake fetch. When IQ already holds the application, the dispatcher links to it instead of failing or re-sending.
const assert = require('node:assert/strict');
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '') || !String(process.env.GCLOUD_PROJECT || '').startsWith('demo-')) throw Error('LOCAL_EMULATOR_REQUIRED');
const admin = require('../../functions/node_modules/firebase-admin');
admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
const { runIqPaymentApplicationHttpDirect } = require('../../functions/lib/modules/paymentApplications/iqExecution');
const { selectExistingIqApplication } = require('../../functions/lib/modules/paymentApplications/iqExistingApplication');
const { isPaymentApplicationAutomationCandidate } = require('../../functions/lib/modules/paymentApplications/callables');

let checks = 0;
const check = (actual, expected, label) => { assert.deepEqual(actual, expected, label); checks++; };
const ORIGIN = 'https://iq.test';
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

// scenario = { listed: bool (deposit and invoice still offered), invoiceToPay, depositBalance, rows: [...] }
function fakeIq(scenario) {
  const calls = { post: 0 };
  global.fetch = async (input, init = {}) => {
    const url = new URL(String(input)), method = init.method || 'GET', q = Object.fromEntries(url.searchParams);
    if (url.pathname === '/users/sessions') return json({ access_token: 'token', user_id: 1, permissions: [{ entity: 'deposits', action: 'view' }, { entity: 'deposits', action: 'create' }, { entity: 'deposits/voucher', action: 'create' }] }, 201);
    if (url.pathname === '/payment_applications/new') {
      if (!q.partner_id) return json({ partner: [{ id: 1, name: 'ELIUT' }] });
      if (!q.client_id) return json({ client: [{ id: 50, name: 'CLIENTE' }] });
      if (!q.company_id) return json({ company: [{ id: 7, name: 'EMPRESA' }] });
      if (!q.deposit_id) return json({ deposits: scenario.listed ? [{ id: 777 }] : [], invoices: scenario.listed ? [{ id: 900 }] : [] });
      return json({ deposit_balance: scenario.depositBalance ?? 58, invoice_to_pay: scenario.invoiceToPay ?? 58 });
    }
    if (url.pathname === '/payment_applications' && method === 'POST') { calls.post++; return json({}, 201); }
    if (url.pathname === '/payment_applications') return json(scenario.rows || []);
    throw new Error(`unexpected IQ call ${method} ${url.pathname}`);
  };
  return calls;
}
const access = { profileId: 'p', profileAlias: 'p', associatedName: 'ELIUT', username: 'u', password: 'p', erpUrl: ORIGIN, apiOrigin: ORIGIN };
const run = () => runIqPaymentApplicationHttpDirect({ access, planId: 'plan', pagoIqFolio: '777', asociadoName: 'ELIUT', clienteName: 'CLIENTE', iqClientId: '50', empresaName: 'EMPRESA', items: [{ key: 'k', solicitudIqFolio: '900', amount: 58 }] });
const row = (id, over = {}) => ({ id, deposit_id: 777, invoice_id: 900, sum: '58.0', operation_status: 'En Operacion', ...over });

(async () => {
  // Pure selection
  const target = { depositId: '777', invoiceId: '900', amount: 58 };
  check(selectExistingIqApplication([row(1)], target), { kind: 'ONE', id: '1' }, 'one exact match');
  check(selectExistingIqApplication([], target), { kind: 'NONE' }, 'none');
  check(selectExistingIqApplication([row(1), row(2)], target), { kind: 'AMBIGUOUS' }, 'two matches are ambiguous');
  check(selectExistingIqApplication([row(1, { sum: '57.99' })], target), { kind: 'NONE' }, 'other amount is not a match');
  check(selectExistingIqApplication([row(1, { operation_status: 'Cancelada' })], target), { kind: 'NONE' }, 'cancelled is not a match');
  check(selectExistingIqApplication([row(1, { invoice_id: 901 })], target), { kind: 'NONE' }, 'other invoice is not a match');

  // Deposit and invoice no longer offered, IQ holds exactly one matching application -> linked, nothing sent
  let calls = fakeIq({ listed: false, rows: [row(173728)] });
  let result = await run();
  check([result.outcome, result.status, result.iqApplicationId, result.iqActionExecuted, calls.post], ['SUCCEEDED', 'HTTP_DIRECT_LINKED_EXISTING', '173728', false, 0], 'an application IQ already has is linked without a POST');

  // Same, balance gone but still listed
  calls = fakeIq({ listed: true, invoiceToPay: 0, rows: [row(173729)] });
  result = await run();
  check([result.status, result.iqApplicationId, calls.post], ['HTTP_DIRECT_LINKED_EXISTING', '173729', 0], 'a spent balance with a matching IQ application is linked');

  // No match, two matches, wrong amount -> normal safe stop, nothing sent
  for (const [label, rows] of [['no match', []], ['two matches', [row(1), row(2)]], ['other amount', [row(3, { sum: '10.0' })]], ['cancelled', [row(4, { operation_status: 'Cancelada' })]]]) {
    calls = fakeIq({ listed: false, rows });
    result = await run();
    check([result.outcome, result.submitClicked, calls.post], ['NOT_SUBMITTED', false, 0], `${label}: stays a safe stop`);
  }

  // Already carried by another PAY0 application -> never linked twice
  await db.doc('pagoAplicaciones/other').set({ iqApplicationId: '173730', pagoId: 'x' });
  calls = fakeIq({ listed: false, rows: [row(173730)] });
  result = await run();
  check([result.outcome, calls.post], ['NOT_SUBMITTED', 0], 'an IQ application another PAY0 application owns is not linked again');

  // Open balance and nothing existing -> the normal POST still happens
  calls = fakeIq({ listed: true, rows: [] });
  result = await run();
  check([result.outcome, result.status, calls.post], ['SUCCEEDED', 'HTTP_DIRECT_CREATED', 1], 'an open balance is still sent once');

  // A safe stop of a deposit recovered from IQ is looked at again; a PAY0 pago is not
  const base = { rootId: 'r', iqDepositId: '777', iqPaymentApplicationAutomationEligible: true, iqPaymentApplicationStatus: 'PREVALIDATED', iqPaymentApplicationExecutionStatus: 'FAILED_SAFE' };
  const synced = { source: 'IQ_IMPORT', importMode: 'DAILY_SYNC', importRunId: 'run-12345678', importVersion: 7, canonicalIqProfileId: 'prof', originalIqEntityId: '777' };
  check(isPaymentApplicationAutomationCandidate({ ...base, ...synced }, 'r'), true, 'an imported pago stopped safely is retried');
  check(isPaymentApplicationAutomationCandidate(base, 'r'), false, 'a PAY0 pago stopped safely is not retried');
  check(isPaymentApplicationAutomationCandidate({ ...base, ...synced, iqPaymentApplicationExecutionStatus: 'SUCCEEDED' }, 'r'), false, 'a finished one is never retried');
  check(isPaymentApplicationAutomationCandidate({ ...base, ...synced, iqPaymentApplicationExecutionStatus: 'UNKNOWN_REVIEW_REQUIRED' }, 'r'), false, 'a review-required one is never retried');
  console.log(JSON.stringify({ ok: true, checks, externalActions: 0 }));
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
