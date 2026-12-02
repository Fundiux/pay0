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
  console.log(JSON.stringify({ ok: true, checks, recoveryState: assessed.state, externalActions: 0 }));
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
