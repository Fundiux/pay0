// Emulator only. A pago brought from IQ: its origin profile resolves from the canonical profile, and applying on it
// moves totalAplicado/saldoDisponible exactly once.
const assert = require('node:assert/strict');
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '') || !String(process.env.GCLOUD_PROJECT || '').startsWith('demo-')) throw Error('LOCAL_EMULATOR_REQUIRED');
const admin = require('../../functions/node_modules/firebase-admin');
admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
global.fetch = async () => { throw Error('EXTERNAL_NETWORK_FORBIDDEN'); };
const { resolveEffectiveIqIdentity } = require('../../functions/lib/modules/iq/originIdentity');
const automatic = require('../../functions/lib/modules/paymentApplications/automaticApplication');
const rootId = `iqorigin-${Date.now()}`;
const otherRoot = `${rootId}-other`;
let checks = 0;
const check = (actual, expected, label) => { assert.deepEqual(actual, expected, label); checks++; };
const code = async (fn) => { try { await fn(); return 'OK'; } catch (error) { return `${error.code}|${String(error.message).split(':')[0]}`; } };

(async () => {
  const profile = (rid, extra = {}) => ({ rootId: rid, active: true, hasPassword: true, username: 'ELIUT', alias: 'PAY0', associatedName: 'ELIUT', ...extra });
  await db.doc('iqCredentialProfiles/profOwn').set(profile(rootId));
  await db.doc('iqCredentialProfiles/profForeign').set(profile(otherRoot));
  await db.doc('iqCredentialProfiles/profOther').set(profile(rootId, { username: 'OTRO' }));
  const resolve = (movement) => resolveEffectiveIqIdentity({ movement, rootId, authorizedActorUid: rootId, encryptionSecret: 'x', includePassword: false });

  const imported = { rootId, source: 'IQ_IMPORT', canonicalIqProfileId: 'profOwn', createdBy: rootId };
  const identity = await resolve(imported);
  check([identity.effectiveIqProfileId, identity.originIqProfileId, identity.identityResolutionReason], ['profOwn', 'profOwn', 'IQ_IMPORT_CANONICAL_PROFILE'], 'IQ_IMPORT with only canonicalIqProfileId resolves its origin');
  check(await code(() => resolve({ ...imported, canonicalIqProfileId: 'profForeign' })), 'permission-denied|La cuenta IQ esta fuera de scope.', 'a canonical profile of another root is refused');
  check(await code(() => resolve({ ...imported, iqExecutionProfileId: 'profOther' })), 'failed-precondition|IDENTITY_ORIGIN_UNRESOLVED', 'conflicting evidence stays unresolved');
  check(await code(() => resolve({ ...imported, source: 'PAY0' })), 'failed-precondition|IDENTITY_ORIGIN_UNRESOLVED', 'a pago not brought from IQ does not use the canonical profile');
  check((await resolve({ ...imported, originIqProfileId: 'profOwn', canonicalIqProfileId: 'profOther' })).identityResolutionReason, 'PERSISTED_ORIGIN', 'a stored origin wins');

  await db.doc(`users/${rootId}`).set({ rootId, role: 'superadmin', active: true, userNumber: 1, name: 'Prueba' });
  await db.doc(`companies/${rootId}`).set({ rootId, active: true, companyNumber: 1 });
  const invoice = { rootId, createdBy: rootId, adminId: rootId, companyId: rootId, status: 'PROCESANDO', moneda: 'MXN', monto: 116, totalAbonado: 0, tipoFactura: 'PPD',
    folio: 'S100C1U1E1', facturaUuid: '11111111-1111-4111-8111-111111111111', facturaSerie: 'F', facturaFolio: '12345' };
  const base = { rootId, createdBy: rootId, adminId: rootId, companyId: rootId, automaticApplicationEligible: true, automaticApplicationRevision: 'ASTRA_V1', status: 'CONCILIADO',
    financialPostingStatus: 'POSTED', moneda: 'MXN', montoTotal: 58, montoDisponibleSolicitudes: 58, montoAplicadoSolicitudes: 0, referencia: 'PAGO S100C1U1E1' };
  async function fixture(suffix, extra) {
    const pagoId = `${rootId}-${suffix}`;
    await db.doc(`clients/${pagoId}`).set({ rootId, active: true, createdBy: rootId, adminId: rootId, clientNumber: 2 });
    await db.doc(`pagos/${pagoId}`).set({ ...base, clienteId: pagoId, ...extra });
    await db.doc(`solicitudes/${pagoId}-i`).set({ ...invoice, clienteId: pagoId });
    await db.doc(`uploads/${pagoId}`).set({ rootId, pagoId, entityId: pagoId, entityType: 'pagos', documentType: 'COMPROBANTE_PAGO', status: 'READY', active: true, storagePath: `roots/${rootId}/receipt.pdf` });
    return pagoId;
  }

  const iqId = await fixture('iq', { source: 'IQ_IMPORT', canonicalIqProfileId: 'profOwn', totalAplicado: 0, saldoDisponible: 58 });
  const results = await Promise.all([automatic.applyAutomaticPayment(iqId), automatic.applyAutomaticPayment(iqId)]);
  check(results.every(r => r.status === 'APPLIED'), true, 'concurrent retry succeeds');
  check((await automatic.applyAutomaticPayment(iqId)).status, 'WAITING', 'a later retry is a no-op');
  const iq = (await db.doc(`pagos/${iqId}`).get()).data();
  check([iq.totalAplicado, iq.saldoDisponible, iq.montoAplicadoSolicitudes, iq.montoDisponibleSolicitudes], [58, 0, 58, 0], 'IQ fields move exactly once, in step with the PAY0 ones');
  check((await db.collection('pagoAplicaciones').where('pagoId', '==', iqId).get()).size, 1, 'one application');

  const payId = await fixture('pay0', {});
  check((await automatic.applyAutomaticPayment(payId)).status, 'APPLIED', 'PAY0 pago applies');
  const pay0 = (await db.doc(`pagos/${payId}`).get()).data();
  check(['totalAplicado' in pay0, 'saldoDisponible' in pay0, pay0.montoAplicadoSolicitudes], [false, false, 58], 'a PAY0 pago does not get the IQ fields');
  // A deposit recovered by the daily sync: no createdBy, no receipt, no eligibility flag.
  const recent = new Date(Date.now() - 5 * 86_400_000), old = new Date('2025-08-10T12:00:00Z');
  const synced = (suffix, extra = {}) => fixture(suffix, { source: 'IQ_IMPORT', importMode: 'DAILY_SYNC', importRunId: 'run-12345678', importVersion: 7, canonicalIqProfileId: 'profOwn', originalIqEntityId: suffix,
    createdBy: null, automaticApplicationEligible: null, automaticApplicationRevision: null, referencia: null, fechaPago: recent, createdAt: extra.fechaPago || recent, totalAplicado: 0, saldoDisponible: 58, ...extra });
  async function bare(id) { const ref = db.doc(`pagos/${id}`); const data = (await ref.get()).data(); delete data.createdBy; delete data.automaticApplicationEligible; delete data.automaticApplicationRevision; delete data.referencia; await ref.set(data); await db.doc(`uploads/${id}`).delete(); return id; }
  const month = new Date().toISOString().slice(0, 7);
  const dated = id => db.doc(`solicitudes/${id}-i`).update({ createdAt: new Date(Date.now() - 6 * 86_400_000), monto: 58 });
  const live = await bare(await synced('live')); await dated(live);
  const first = await automatic.applyAutomaticPayment(live);
  check(first.status, 'APPLIED', 'a recent deposit recovered from IQ applies without a receipt or createdBy');
  const liveDoc = (await db.doc(`pagos/${live}`).get()).data();
  check([liveDoc.totalAplicado, liveDoc.saldoDisponible, liveDoc.iqPaymentApplicationStatus, liveDoc.iqPaymentApplicationAutomationEligible], [58, 0, 'PAY0_APPLIED_PENDING_IQ_PLAN', true], 'its IQ fields move and the IQ plan is queued');
  const app = (await db.collection('pagoAplicaciones').where('pagoId', '==', live).get()).docs;
  check([app.length, app[0].get('createdBy')], [1, rootId], 'one application, recorded under the responsible user');
  check((await automatic.applyAutomaticPayment(live)).status, 'WAITING', 'a retry applies nothing more');
  check((await db.doc(`pagos/${live}`).get()).get('totalAplicado'), 58, 'a retry does not count the application twice');

  const legacy = await bare(await synced('legacy', { importMode: null })); await dated(legacy);
  check((await automatic.applyAutomaticPayment(legacy)).status, 'WAITING', 'legacy historical imports stay suppressed');
  const ancient = await bare(await synced('ancient', { fechaPago: old })); await dated(ancient);
  check((await automatic.applyAutomaticPayment(ancient)).status, 'WAITING', 'a deposit older than 30 days is not applied automatically');
  check((await db.collection('pagoAplicaciones').where('pagoId', 'in', [legacy, ancient]).get()).size, 0, 'neither created an application');

  const sweep = await bare(await synced('sweep')); await dated(sweep);
  const totals = await automatic.reevaluatePaymentsInReview();
  check((await db.doc(`pagos/${sweep}`).get()).get('totalAplicado'), 58, 'the periodic sweep reaches an imported deposit that was never decided');
  check(totals.applied >= 1, true, 'the sweep reports it');
  const again = await automatic.reevaluatePaymentsInReview();
  check((await db.doc(`pagos/${sweep}`).get()).get('totalAplicado'), 58, 'a second sweep leaves it alone');
  void again; void month;
  console.log(JSON.stringify({ ok: true, checks, externalActions: 0 }));
})().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
