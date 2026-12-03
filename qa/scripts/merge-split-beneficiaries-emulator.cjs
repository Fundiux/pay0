'use strict';
// The one-time repair on a Firestore emulator: merge, keep ids and history, idempotent, and the cases it must not touch.
const assert = require('node:assert/strict');
assert.match(process.env.GCLOUD_PROJECT || '', /^demo-/, 'demo project required');
assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^127\.0\.0\.1:\d+$/, 'loopback Firestore emulator required');
const admin = require('../../functions/node_modules/firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
const { loadMergeInputs, planFromInputs, applyMergeGroup } = require('../../functions/lib/modules/beneficiaries/beneficiaryMerge.js');
const run = `mg-${Date.now()}`, rootId = `${run}-root`, c = `${run}-c`, id = n => `${run}-${n}`;
const ben = (name, nombre, extra = {}) => db.doc(`clientBeneficiaries/${id(name)}`).set({ rootId, clientId: c, active: true, nombre, ...extra });
const met = (name, owner, clabe, extra = {}) => db.doc(`clientBeneficiaryMethods/${id(name)}`).set({ rootId, clientId: c, beneficiaryId: id(owner), clabe, bankName: 'BBVA', last4: clabe.slice(-4), active: true, internalAccount: true, iqLinksByCatalog: { 'iq-group-rr': { status: 'LINKED', iqAccountId: 5 } }, ...extra });
const mine = async () => { const input = await loadMergeInputs(db); return planFromInputs({ ...input, beneficiaries: input.beneficiaries.filter(b => b.clientId === c) }); };

(async () => {
  await ben('b1', 'ELIUT BARRERA SOSA', { beneficiaryNumber: 1, beneficiaryFolio: 'B1C1U1', createdAt: admin.firestore.Timestamp.fromMillis(1000), methodCount: 1 });
  await ben('b2', 'Eliut Barrera Sosa', { beneficiaryNumber: 4, beneficiaryFolio: 'B4C1U1', createdAt: admin.firestore.Timestamp.fromMillis(2000), methodCount: 1 });
  await ben('b3', 'ELIUT BARRERA SOSA', { beneficiaryNumber: 6, beneficiaryFolio: 'B6C1U1', createdAt: admin.firestore.Timestamp.fromMillis(3000), methodCount: 1 });
  await ben('other', 'OTRA PERSONA', { beneficiaryNumber: 2, beneficiaryFolio: 'B2C1U1' });
  await met('m1', 'b1', '012180000000000011'); await met('m2', 'b2', '012180000000000022'); await met('m3', 'b3', '012180000000000033'); await met('mo', 'other', '012180000000000044');
  await db.doc(`clientDispersions/${id('d')}`).set({ rootId, clientId: c, beneficiaryId: id('b2'), methodId: id('m2') });

  const plan = await mine();
  assert.equal(plan.length, 1);
  assert.deepEqual([plan[0].target, plan[0].switchOff.length, plan[0].moves.length], [id('b1'), 2, 2]);
  assert.equal(await applyMergeGroup(db, plan[0]), 'MERGED');
  const m2 = (await db.doc(`clientBeneficiaryMethods/${id('m2')}`).get()).data();
  assert.deepEqual([m2.beneficiaryId, m2.beneficiaryFolio, m2.mergedFromBeneficiaryId, m2.active, m2.iqLinksByCatalog['iq-group-rr'].iqAccountId], [id('b1'), 'B1C1U1', id('b2'), true, 5], 'the method keeps its id, link and state');
  const b2 = (await db.doc(`clientBeneficiaries/${id('b2')}`).get()).data();
  assert.deepEqual([b2.active, b2.mergedIntoBeneficiaryId], [false, id('b1')], 'emptied card is switched off, not deleted');
  assert.equal((await db.doc(`clientBeneficiaries/${id('b1')}`).get()).data().methodCount, 3);
  assert.equal((await db.doc(`clientBeneficiaries/${id('other')}`).get()).data().active, true, 'another person is untouched');
  assert.equal((await db.doc(`clientDispersions/${id('d')}`).get()).data().beneficiaryId, id('b2'), 'history keeps its own reference');
  assert.equal((await db.doc(`clientBeneficiaries/${id('b2')}`).get()).exists, true, 'the old reference still resolves');
  // Idempotent: nothing left to merge, and applying the same group again changes nothing.
  assert.equal((await mine()).length, 0);
  assert.equal(await applyMergeGroup(db, plan[0]), 'NOTHING_TO_DO');
  assert.equal((await db.doc(`clientBeneficiaries/${id('b1')}`).get()).data().methodCount, 3);
  // Different RFC stays for review and is never applied; a changed destination stops the group.
  await ben('r1', 'JUAN', { beneficiaryNumber: 1, rfc: 'AAA010101AAA' }); await ben('r2', 'Juan', { beneficiaryNumber: 2, rfc: 'BBB010101BBB' });
  const review = (await mine()).find(g => g.name.toUpperCase() === 'JUAN');
  assert.equal(review.review, 'RFC_O_CURP_DISTINTOS');
  assert.equal(await applyMergeGroup(db, review), 'SKIPPED_REVIEW');
  await ben('s1', 'MARIA', { beneficiaryNumber: 1 }); await ben('s2', 'Maria', { beneficiaryNumber: 2 }); await met('ms2', 's2', '012180000000000055');
  const stale = (await mine()).find(g => g.name.toUpperCase() === 'MARIA');
  await db.doc(`clientBeneficiaries/${id('s1')}`).update({ active: false });
  assert.equal(await applyMergeGroup(db, stale), 'CHANGED_SINCE_PLAN');
  assert.equal((await db.doc(`clientBeneficiaryMethods/${id('ms2')}`).get()).data().beneficiaryId, id('s2'));
  console.log('PASS merge split beneficiaries emulator');
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
