// Emulator only. Goes through continuePaymentApplicationImmediately -> processPaymentApplicationAutomationCandidate -> the real enqueue.
// Only the plan resume and the Cloud Tasks call are replaced; no IQ call exists in this path.
const assert = require('node:assert/strict');
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '') || !String(process.env.GCLOUD_PROJECT || '').startsWith('demo-')) throw Error('LOCAL_EMULATOR_REQUIRED');
const admin = require('../../functions/node_modules/firebase-admin');
admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
const iqPlan = require('../../functions/lib/modules/paymentApplications/iqPlan');
const queue = require('../../functions/lib/modules/iq/iqOnDemandTaskQueue');
const { continuePaymentApplicationImmediately } = require('../../functions/lib/modules/paymentApplications/callables');

let checks = 0;
const check = (actual, expected, label) => { assert.deepEqual(actual, expected, label); checks++; };
const HASH = 'a'.repeat(64), rootId = 'root-retry';
const queued = [];
queue.enqueueIqOnDemandTaskH4D64 = async input => { queued.push(input.taskId); return { taskId: input.taskId, duplicate: false }; };
let planStatus = 'FAILED_SAFE';
iqPlan.resumePaymentApplicationIqPlan = async ({ pagoId }) => ({ planId: `plan-${pagoId}`, planHash: HASH, iqExecutionStatus: planStatus });

const synced = { source: 'IQ_IMPORT', importMode: 'DAILY_SYNC', importRunId: 'run-12345678', importVersion: 7, canonicalIqProfileId: 'prof', originalIqEntityId: '777' };

async function seed(id, { pago = {}, plan = {}, execution = 'FAILED_SAFE' } = {}) {
  planStatus = execution;
  await db.doc(`pagoApplicationReservations/res-${id}`).set({ rootId, pagoId: id, createdBy: rootId, adminId: rootId });
  await db.doc(`pagos/${id}`).set({
    rootId, iqDepositId: '777', iqPaymentApplicationAutomationEligible: true, iqPaymentApplicationReservationId: `res-${id}`,
    iqPaymentApplicationStatus: 'PREVALIDATED', iqPaymentApplicationExecutionStatus: execution, ...pago,
  });
  await db.doc(`pagoApplicationIqPlans/plan-${id}`).set({
    rootId, createdBy: rootId, planHash: HASH, reservationId: `res-${id}`, prevalidationStatus: 'PASSED', iqExecutionStatus: execution,
    iqExecutionDispatchStatus: 'FAILED_SAFE', iqExecutionDispatchAttemptCount: 1, ...plan,
  });
}

(async () => {
  await db.doc(`users/${rootId}`).set({ role: 'superadmin', active: true, rootId });
  await db.doc(`iqIntegrationConfigs/${rootId}`).set({ enabled: true, automation: { aplicacionPagos: true } });

  // An imported pago stopped safely goes through the real enqueue with attempt 2 and a new task
  await seed('imp', { pago: synced });
  let result = await continuePaymentApplicationImmediately('imp');
  check([result.action, queued.length], ['QUEUED', 1], 'an imported FAILED_SAFE pago is queued again');
  const plan = (await db.doc('pagoApplicationIqPlans/plan-imp').get()).data();
  check([plan.iqExecutionDispatchAttemptCount, plan.iqExecutionDispatchStatus, /-2-/.test(queued[0])], [2, 'QUEUED', true], 'attempt 2 with a new task id');

  // A PAY0-native pago stopped safely is still left alone (not even a candidate)
  await seed('native');
  result = await continuePaymentApplicationImmediately('native');
  check([result.action, queued.length], ['SKIPPED', 1], 'a PAY0 FAILED_SAFE pago is not retried');

  // Imported but the application status is no longer PREVALIDATED -> not retried
  await seed('imp-other', { pago: { ...synced, iqPaymentApplicationStatus: 'PAY0_APPLIED_PENDING_IQ_PLAN' } });
  result = await continuePaymentApplicationImmediately('imp-other');
  check([result.action, queued.length], ['SKIPPED', 1], 'imported pago whose plan is not PREVALIDATED is not retried');

  // The review-required statuses stay absolute stops, whatever the origin
  for (const status of ['UNKNOWN_REVIEW_REQUIRED', 'REJECTED_REVIEW_REQUIRED', 'IN_PROGRESS', 'SUCCEEDED']) {
    await seed(`imp-${status}`, { pago: { ...synced, iqPaymentApplicationExecutionStatus: 'FAILED_SAFE' }, execution: status });
    result = await continuePaymentApplicationImmediately(`imp-${status}`);
    check([result.action, queued.length], ['SKIPPED', 1], `${status} is never re-enqueued`);
  }

  // A plan without an approved prevalidation is refused by the enqueue itself
  await seed('imp-noprev', { pago: synced, plan: { prevalidationStatus: 'FAILED' } });
  result = await continuePaymentApplicationImmediately('imp-noprev');
  check([result.action === 'QUEUED', queued.length], [false, 1], 'nothing queued without an approved prevalidation');

  // A plan already queued is reused, not queued twice
  await seed('imp-dup', { pago: synced, plan: { iqExecutionDispatchStatus: 'QUEUED', iqExecutionDispatchTaskId: 't-existing', iqExecutionDispatchGeneration: 'g' } });
  result = await continuePaymentApplicationImmediately('imp-dup');
  check(queued.length, 1, 'an already queued plan does not get a second task');

  // Retry cap: 11 attempts still queue the 12th; 12 attempts stop for review and the pago stops being a candidate
  await seed('imp-11', { pago: synced, plan: { iqExecutionDispatchAttemptCount: 11 } });
  result = await continuePaymentApplicationImmediately('imp-11');
  check([result.action, queued.length], ['QUEUED', 2], 'attempt 12 is still queued');
  await seed('imp-12', { pago: synced, plan: { iqExecutionDispatchAttemptCount: 12 } });
  result = await continuePaymentApplicationImmediately('imp-12');
  const capped = (await db.doc('pagos/imp-12').get()).data();
  check([result.action, queued.length, Boolean(capped.iqSafeStopRetryExhaustedAt), capped.iqPaymentApplicationAutomationLastAction], ['SKIPPED', 2, true, 'SAFE_STOP_RETRY_LIMIT'], 'after 12 attempts nothing is queued and the pago is marked for review');
  result = await continuePaymentApplicationImmediately('imp-12');
  check([result.action, queued.length], ['SKIPPED', 2], 'an exhausted pago is no longer a candidate');
  check(require('../../functions/lib/modules/paymentApplications/callables').isPaymentApplicationAutomationCandidate({ ...capped, iqSafeStopRetryExhaustedAt: new Date() }, rootId), false, 'candidate check excludes exhausted pagos');

  console.log(JSON.stringify({ ok: true, checks, externalActions: 0 }));
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
