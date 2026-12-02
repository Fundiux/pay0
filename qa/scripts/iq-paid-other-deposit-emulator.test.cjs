// Emulator only; no IQ call. An application PAY0 booked on one deposit while IQ paid the invoice with another is confirmed
// by IQ evidence alone: the complement follow-up moves on and looks the complement up on IQ's deposit; pagos stay untouched.
const assert = require('node:assert/strict');
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '') || !String(process.env.GCLOUD_PROJECT || '').startsWith('demo-')) throw Error('LOCAL_EMULATOR_REQUIRED');
const admin = require('../../functions/node_modules/firebase-admin');
admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
const { reconcilePaymentComplement, complementRequestId } = require('../../functions/lib/modules/paymentApplications/complementFollowup');
const { assessLocalIqRecovery } = require('../../functions/lib/modules/paymentApplications/complementRecoveryPlan');
const el = require('../../functions/lib/modules/paymentApplications/iqPaidElsewhere');

let checks = 0;
const check = (actual, expected, label) => { assert.deepEqual(actual, expected, label); checks++; };
const rootId = 'root-pe', UUID = '11111111-2222-4333-8444-555555555555';
const row = (id, dep, inv, sum, status = 'En Operacion') => ({ id, deposit_id: dep, invoice_id: inv, sum, operation_status: status });
const inv = { operation_status: 'En Operacion', sum: '48720.0', paid: '48720.0', client: 'MUNICIPIO', company: 'URIZOR' };
const dep = { conciliation_status: 'Conciliado', operation_status: 'En Operacion', sum: '48720.0', client: 'MUNICIPIO', company: 'URIZOR' };
const verdict = over => el.evaluatePaidElsewhere({ invoice: inv, deposit: dep, paying: { kind: 'ONE', applicationId: '155211', depositId: '214751' }, amount: 48720, ownDepositId: '208843', ...over });

(async () => {
  // Pure selection and verdict
  check(el.selectPayingIqApplication([row(1, 214751, 170483, '48720.0')], { invoiceId: '170483', amount: 48720 }), { kind: 'ONE', applicationId: '1', depositId: '214751' }, 'one exact live application');
  check(el.selectPayingIqApplication([row(1, 1, 170483, '48720.0'), row(2, 2, 170483, '10.0')], { invoiceId: '170483', amount: 48720 }).kind, 'AMBIGUOUS', 'a split payment is not this case');
  check(el.selectPayingIqApplication([row(1, 1, 170483, '48720.0', 'Cancelada')], { invoiceId: '170483', amount: 48720 }).kind, 'NONE', 'cancelled does not count');
  check(el.selectPayingIqApplication([row(1, 1, 170483, '48000.0')], { invoiceId: '170483', amount: 48720 }).kind, 'AMBIGUOUS', 'a live application of another amount is not a match');
  check(verdict(), { ok: true, applicationId: '155211', depositId: '214751' }, 'a fully paid invoice with one exact application verifies');
  check(verdict({ ownDepositId: '214751' }).reason, 'IQ_USES_OWN_DEPOSIT', 'IQ using PAY0 own deposit is not this case');
  check(verdict({ invoice: { ...inv, paid: '0.0' } }).reason, 'IQ_INVOICE_NOT_FULLY_PAID', 'unpaid invoice never verifies');
  check(verdict({ deposit: { ...dep, conciliation_status: 'Pendiente' } }).reason, 'IQ_DEPOSIT_NOT_CONCILIATED', 'unconciliated deposit never verifies');
  check(verdict({ deposit: { ...dep, client: 'OTRO' } }).reason, 'IQ_DEPOSIT_OTHER_CLIENT', 'deposit of another client never verifies');
  check(verdict({ deposit: { ...dep, sum: '10.0' } }).reason, 'IQ_DEPOSIT_AMOUNT_DIFFERS', 'deposit of another amount never verifies');
  check(verdict({ paying: { kind: 'NONE' } }).reason, 'IQ_NO_PAYING_APPLICATION', 'no application never verifies');

  // Confirmation gate
  const base = { iqApplicationStatus: 'PREVALIDATED', iqActionExecuted: false };
  const other = { iqApplicationStatus: el.IQ_PAID_OTHER_DEPOSIT, iqApplicationId: '155211', iqPaidDepositId: '214751', iqPaidVerifiedAt: new Date() };
  check([el.isIqConfirmedApplication(base), el.isIqConfirmedApplication({ iqApplicationStatus: 'IQ_APPLIED', iqActionExecuted: true }), el.isIqConfirmedApplication(other)], [false, true, true], 'confirmation gate');
  check(el.isIqConfirmedApplication({ ...other, iqPaidVerifiedAt: undefined }), false, 'unverified evidence is not confirmation');
  check(el.isIqConfirmedApplication({ ...other, iqPaidDepositId: 'x' }), false, 'a bad deposit is not confirmation');
  check([el.iqConfirmedDepositId(other, { pagoIqFolio: '208843' }), el.iqConfirmedDepositId(base, { pagoIqFolio: '208843' })], ['214751', '208843'], 'complement deposit is IQ own when paid by another');

  // Complement row follows the application
  await db.doc('solicitudes/sol').set({ rootId, folio: 'S2', iqFolio: '170483', facturaUuid: UUID, status: 'COMPLETADA' });
  await db.doc('pagos/pago').set({ rootId, folio: 'P5', status: 'APLICADO_TOTAL', moneda: 'MXN' });
  const appBase = { rootId, solicitudId: 'sol', pagoId: 'pago', status: 'APLICADA', invoiceType: 'PPD', montoAplicado: 48720, numeroParcialidad: 1, saldoAnterior: 48720, saldoInsoluto: 0, folio: 'A1', iqPlanId: 'plan', iqExecutionAttemptId: 'att', ...base };
  await db.doc('pagoAplicaciones/app').set(appBase);
  await reconcilePaymentComplement('app');
  const reqRef = db.doc(`paymentComplementRequests/${complementRequestId(rootId, 'app')}`);
  check((await reqRef.get()).get('status'), 'WAITING_IQ_APPLICATION', 'before: waits for the IQ application');
  const pagoBefore = (await db.doc('pagos/pago').get()).data();
  await db.doc('pagoAplicaciones/app').update(other);
  await reconcilePaymentComplement('app');
  check([(await reqRef.get()).get('status'), (await reqRef.get()).get('revision')], ['PENDING_PROVIDER_CONTRACT', 2], 'after: the complement follow-up moves on');
  check((await db.doc('pagos/pago').get()).data(), pagoBefore, 'the pago is untouched');
  check((await db.doc('pagoAplicaciones/app').get()).get('montoAplicado'), 48720, 'amounts untouched');

  // Recovery assessment no longer waits for the IQ application
  await db.doc('pagoApplicationIqPlans/plan').set({ rootId, pagoId: 'pago', iqExecutionProfileId: 'prof', pagoIqFolio: '208843' });
  await db.doc('pagoApplicationIqAttempts/att').set({ rootId, planId: 'plan', profileId: 'prof', createdBy: 'u1' });
  await db.doc('solicitudes/sol').update({ tipoFactura: 'PPD', iqId: '170483' });
  const assessed = await assessLocalIqRecovery(rootId, 'app');
  check(assessed.state !== 'WAITING_IQ_APPLICATION', true, 'recovery no longer waits for an IQ application');

  // Rejected stored invoice -> the live one with the same folio, client, company and amount
  const live = (id, over = {}) => ({ id, folio: '7537', series: 'A', operation_status: 'En Operacion', client: 'MUNICIPIO', company: 'URIZOR', sum: '48720.0', ...over });
  const target = { folio: '7537', serie: 'A', client: 'MUNICIPIO', company: 'URIZOR', amount: 48720, excludeId: '176048' };
  check(el.selectActiveIqInvoice([live(175331), live(176048, { operation_status: 'Rechazada' })], target), { kind: 'ONE', id: '175331' }, 'the live invoice replaces the rejected one');
  check(el.selectActiveIqInvoice([live(175331), live(175332)], target).kind, 'AMBIGUOUS', 'two live invoices are ambiguous');
  check(el.selectActiveIqInvoice([live(175331, { company: 'OTRA' })], target).kind, 'NONE', 'another company does not match');
  check(el.selectActiveIqInvoice([live(175331, { sum: '1.0' })], target).kind, 'NONE', 'another amount does not match');
  check([el.isDeadIqInvoice({ operation_status: 'Rechazada' }), el.isDeadIqInvoice({ operation_status: 'En Operacion' }), el.isDeadIqInvoice(undefined)], [true, false, true], 'dead invoice detection');

  // The daily pass, end to end with a fake IQ: nothing is sent, the application and the solicitud are corrected once
  const { reconcilePaidInIqOtherDeposit, isPaidElsewhereCandidate } = require('../../functions/lib/modules/paymentApplications/iqPaidElsewhereAuto');
  const providers = require('../../functions/lib/modules/paymentApplications/complementProviders');
  const real = providers.iqSession;
  providers.iqSession = async () => ({ apiOrigin: 'https://iq.test', accessToken: 't', accessTokenExpiresAtMs: null });
  const json = body => ({ ok: true, status: 200, json: async () => body });
  let reads = 0, writes = 0;
  global.fetch = async (input, init = {}) => {
    const url = new URL(String(input)), q = Object.fromEntries(url.searchParams);
    if ((init.method || 'GET') !== 'GET') { writes++; throw Error('IQ_WRITE_FORBIDDEN'); }
    reads++;
    if (url.pathname === '/invoices' && q['filter[id]'] === '176048') return json([live(176048, { operation_status: 'Rechazada' })]);
    if (url.pathname === '/invoices' && q['filter[folio]'] === '7537') return json([live(176048, { operation_status: 'Rechazada' }), live(175331)]);
    if (url.pathname === '/invoices' && q['filter[id]'] === '175331') return json([live(175331, { paid: '48720.0' })]);
    if (url.pathname === '/payment_applications') return json([{ id: 154797, deposit_id: 211141, invoice_id: 175331, sum: '48720.0', operation_status: 'En Operacion' }]);
    if (url.pathname === '/deposits') return json([{ id: 211141, conciliation_status: 'Conciliado', operation_status: 'En Operacion', sum: '48720.0', client: 'MUNICIPIO', company: 'URIZOR' }]);
    throw Error('unexpected ' + url.pathname);
  };
  await db.doc('solicitudes/sol2').set({ rootId, folio: 'S4', iqFolio: '176048', facturaFolio: '7537', facturaSerie: 'A', facturaUuid: UUID, status: 'COMPLETADA', clienteId: 'c' });
  await db.doc('pagos/pago2').set({ rootId, folio: 'P6', status: 'APLICADO_TOTAL', iqDepositId: '214751' });
  await db.doc('pagoApplicationIqPlans/plan2').set({ rootId, pagoId: 'pago2', iqExecutionProfileId: 'prof', pagoIqFolio: '214751' });
  await db.doc('pagoApplicationIqAttempts/att2').set({ rootId, planId: 'plan2', profileId: 'prof', createdBy: 'u1' });
  await db.doc('pagoAplicaciones/app2').set({ ...appBase, solicitudId: 'sol2', pagoId: 'pago2', folio: 'A2', iqPlanId: 'plan2', iqExecutionAttemptId: 'att2' });
  check(isPaidElsewhereCandidate((await db.doc('pagoAplicaciones/app2').get()).data()), true, 'a PREVALIDATED PPD application is a candidate');
  check(isPaidElsewhereCandidate((await db.doc('pagoAplicaciones/app').get()).data()), false, 'an already marked application is not');
  const dry = await reconcilePaidInIqOtherDeposit('app2', { write: false });
  check([dry.state, dry.iqApplicationId, dry.iqPaidDepositId, dry.iqFolioFix], ['WOULD_MARK', '154797', '211141', { from: '176048', to: '175331' }], 'dry run reports what it would do');
  check([(await db.doc('solicitudes/sol2').get()).get('iqFolio'), (await db.doc('pagoAplicaciones/app2').get()).get('iqApplicationStatus'), (await db.doc('iqPaidElsewhereChecks/app2').get()).exists], ['176048', 'PREVALIDATED', false], 'dry run writes nothing');
  const done = await reconcilePaidInIqOtherDeposit('app2', { write: true });
  check(done.state, 'MARKED', 'the daily pass marks it');
  const after = (await db.doc('pagoAplicaciones/app2').get()).data();
  check([after.iqApplicationStatus, after.iqApplicationId, after.iqPaidDepositId, after.iqPaidVerifiedBy], [el.IQ_PAID_OTHER_DEPOSIT, '154797', '211141', 'SYSTEM'], 'application carries the IQ evidence');
  check([(await db.doc('solicitudes/sol2').get()).get('iqFolio'), (await db.doc('pagos/pago2').get()).get('iqDepositId'), (await db.doc('pagoApplicationIqPlans/plan2').get()).get('pagoIqFolio')], ['175331', '214751', '214751'], 'solicitud iqFolio corrected; pago and plan untouched');
  check((await reconcilePaidInIqOtherDeposit('app2', { write: true })).reason, 'NOT_A_CANDIDATE', 'a marked application is never looked at again');
  check([writes, reads > 0], [0, true], 'IQ was only read');

  // A failing IQ read leaves everything as it was and is not retried the same day
  await db.doc('pagoAplicaciones/app3').set({ ...appBase, solicitudId: 'sol2', pagoId: 'pago2', folio: 'A3', iqPlanId: 'plan2', iqExecutionAttemptId: 'att2' });
  global.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  const failed = await reconcilePaidInIqOtherDeposit('app3', { write: true });
  check([failed.state, (await db.doc('pagoAplicaciones/app3').get()).get('iqApplicationStatus')], ['NOT_OK', 'PREVALIDATED'], 'an IQ failure writes nothing to the application');
  check((await reconcilePaidInIqOtherDeposit('app3', { write: true })).reason, 'CHECKED_RECENTLY', 'tried once a day only');
  providers.iqSession = real;

  console.log(JSON.stringify({ ok: true, checks, recoveryState: assessed.state, externalActions: 0 }));
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
