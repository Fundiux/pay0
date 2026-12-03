'use strict';
// A user's own accounts on a real Firestore emulator: enable, re-enable, deactivate, client trigger and blocked receipt.
//   node scripts/run-firebase-clean-env.mjs emulators:exec --config firebase.emulator-tests.json --project demo-pay0 \
//     --only firestore "node qa/scripts/internal-beneficiaries-emulator.cjs"
const assert = require('node:assert/strict');
assert.match(process.env.GCLOUD_PROJECT || '', /^demo-/, 'demo project required');
assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^127\.0\.0\.1:\d+$/, 'loopback Firestore emulator required');
global.fetch = async () => { throw Error('EXTERNAL_NETWORK_FORBIDDEN'); };
process.env.COMMISSION_ACCOUNT_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

const admin = require('../../functions/node_modules/firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
const lib = '../../functions/lib/modules/';
const accounts = require(lib + 'commissionDistributions/personalAccountCallables.js');
const { syncInternalBeneficiariesOnClient } = require(lib + 'commissionDistributions/internalBeneficiaries.js');
const { sendGateBlock } = require(lib + 'documentDelivery/whatsappUserSendGate.js');

const run = `ib-${Date.now()}`, rootId = `${run}-root`, me = `${run}-me`, other = `${run}-other`;
const clabe = '030580900049084062';
const id = name => `${run}-${name}`;
const auth = { uid: me, token: {} };
const input = { beneficiaryName: 'EUNICE CALDERON', methodTipo: 'DEBITO', bankName: 'BAJIO', bankCode: '030', instrumentType: 'CLABE', instrumentNumber: clabe };
const methods = async () => (await db.collection('clientBeneficiaryMethods').where('rootId', '==', rootId).get()).docs.map(doc => ({ id: doc.id, ...doc.data() }));
const of = (rows, client) => rows.find(row => row.clientId === id(client));
const create = () => accounts.createPersonalCommissionAccount.run({ auth, data: input });
async function changeClient(name, patch) {
  const ref = db.doc(`clients/${id(name)}`), before = (await ref.get()).data();
  await ref.set(patch, { merge: true });
  const after = (await ref.get()).data();
  const snap = data => data ? { exists: true, data: () => data } : undefined;
  await syncInternalBeneficiariesOnClient.run({ params: { clientId: id(name) }, data: { before: snap(before), after: snap(after) } });
}

(async () => {
  await db.doc(`users/${me}`).set({ rootId, role: 'superadmin', userNumber: 1, username: 'me', active: true, isActive: true });
  await db.doc(`users/${other}`).set({ rootId, role: 'admin', userNumber: 2, username: 'other', active: true, isActive: true });
  const client = (name, data) => db.doc(`clients/${id(name)}`).set({ rootId, active: true, ...data });
  await client('a', { adminId: me, clientNumber: 1 });
  await client('b', { createdBy: me, clientNumber: 2 });
  await client('nonumber', { adminId: me });
  await client('foreign', { adminId: other, managedByUserId: me, createdBy: me, clientNumber: 3 });
  await client('manual', { adminId: me, clientNumber: 4 });
  // A beneficiary the client already had with the same account.
  const { internalMethodId } = require(lib + 'commissionDistributions/internalBeneficiaryDomain.js');
  const manualId = internalMethodId(id('manual'), 'CLABE', clabe);
  await db.doc(`clientBeneficiaries/${id('manual-b')}`).set({ rootId, clientId: id('manual'), active: true, nombre: 'PREVIO' });
  await db.doc(`clientBeneficiaryMethods/${manualId}`).set({ rootId, clientId: id('manual'), beneficiaryId: id('manual-b'), active: true, clabe });

  const first = await create();
  assert.deepEqual([first.totalClients, first.enabledClients, first.pendingClients], [4, 3, 1]);
  let rows = await methods();
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.internalAccount === true && row.internalOwnerUid === me));
  assert.ok(!of(rows, 'foreign') && !of(rows, 'nonumber'));
  assert.match(of(rows, 'a').beneficiaryFolio, /^B1C1U1$/);

  const again = await create();
  assert.equal(again.enabledClients, 3);
  assert.equal((await methods()).length, 3);
  assert.equal((await db.doc(`clientBeneficiaries/${of(await methods(), 'a').beneficiaryId}`).get()).data().beneficiaryFolio, 'B1C1U1');

  await accounts.deactivatePersonalCommissionAccount.run({ auth, data: { accountId: first.accountId } });
  rows = await methods();
  assert.equal(of(rows, 'a').active, false);
  assert.equal(of(rows, 'b').active, false);
  assert.equal(of(rows, 'manual').active, true);

  await create();
  rows = await methods();
  assert.ok(rows.every(row => row.active === true && row.internalDisabled === undefined));
  assert.equal(rows.length, 3);

  await client('new', { adminId: me, clientNumber: 5 });
  const added = (await db.doc(`clients/${id('new')}`).get()).data();
  await syncInternalBeneficiariesOnClient.run({ params: { clientId: id('new') }, data: { after: { exists: true, data: () => added } } });
  assert.equal(of(await methods(), 'new').active, true);
  await changeClient('new', { adminId: other });
  assert.equal(of(await methods(), 'new').active, false);
  await changeClient('new', { adminId: me });
  assert.equal(of(await methods(), 'new').active, true);
  await changeClient('nonumber', { clientNumber: 6 });
  assert.equal(of(await methods(), 'nonumber').active, true);

  const dispersionId = id('dispersion');
  await db.doc(`clientDispersions/${dispersionId}`).set({ rootId, clientId: id('a'), adminId: me, methodId: of(await methods(), 'a').id });
  const block = await sendGateBlock(db, ref => ref.get(), {}, { sourceType: 'DISPERSION_COMPROBANTE', sourceId: dispersionId, clienteId: id('a'), rootId });
  assert.equal(block.reason, 'OWNER_RECEIPT_BLOCKED');
  // An AMEX has 15 digits and goes through the whole capture: encryption, copies and full-number read.
  const amex = '376700000000007';
  const card = await accounts.createPersonalCommissionAccount.run({ auth, data: { beneficiaryName: 'TITULAR AMEX', methodTipo: 'AMEX', bankName: 'AMERICAN EXPRESS', bankCode: '103', instrumentType: 'CARD', instrumentNumber: amex } });
  assert.ok(card.enabledClients > 0);
  const copy = (await methods()).find(row => row.internalAccountId === card.accountId);
  assert.deepEqual([copy.tipo, copy.destinationKind, copy.cardNumber], ['AMEX', 'TARJETA', amex]);
  const shown = await accounts.revealPersonalCommissionAccountNumber.run({ auth, data: { accountIds: [card.accountId] } });
  assert.equal(shown.accounts[0].instrumentNumber, amex);
  await assert.rejects(accounts.createPersonalCommissionAccount.run({ auth, data: { beneficiaryName: 'CORTA', methodTipo: 'TDC', bankName: 'BBVA MEXICO', bankCode: '012', instrumentType: 'CARD', instrumentNumber: amex } }));

  // One person in one client is one beneficiary: a second account of the same name (other accents, case) joins it.
  const clabeOf = first17 => { const w = [3, 7, 1]; const sum = [...first17].reduce((t, d, i) => t + ((Number(d) * w[i % 3]) % 10), 0); return first17 + String((10 - (sum % 10)) % 10); };
  const second = clabeOf('03058090004908407');
  const beneficiariesOf = async client => (await db.collection('clientBeneficiaries').where('clientId', '==', id(client)).where('active', '==', true).get()).docs;
  const before = (await beneficiariesOf('a')).length;
  const two = await accounts.createPersonalCommissionAccount.run({ auth, data: { ...input, beneficiaryName: 'Eunice Calderón', instrumentNumber: second } });
  const aRows = (await methods()).filter(row => row.clientId === id('a') && row.internalAccount === true && row.active !== false && ['EUNICE CALDERON', 'EUNICE CALDERÓN'].includes((row.beneficiaryName || 'EUNICE CALDERON')) );
  const mine = (await methods()).filter(row => row.clientId === id('a') && (row.clabe === clabe || row.clabe === second));
  assert.equal(mine.length, 2, 'both accounts are methods of client a');
  assert.equal(new Set(mine.map(row => row.beneficiaryId)).size, 1, 'one beneficiary for both accounts');
  assert.equal((await beneficiariesOf('a')).length, before, 'no new beneficiary card');
  assert.equal(mine[0].beneficiaryFolio, 'B1C1U1');
  assert.equal(aRows.length >= 1, true);
  // The client already had a beneficiary with that name: the account joins it and no cbi_ beneficiary is created.
  await client('same', { adminId: me, clientNumber: 7 });
  await db.doc(`clientBeneficiaries/${id('same-b')}`).set({ rootId, clientId: id('same'), active: true, nombre: 'eunice calderón', beneficiaryNumber: 9, beneficiaryFolio: 'B9C7U1' });
  const sameData = (await db.doc(`clients/${id('same')}`).get()).data();
  await syncInternalBeneficiariesOnClient.run({ params: { clientId: id('same') }, data: { after: { exists: true, data: () => sameData } } });
  const inSame = (await methods()).filter(row => row.clientId === id('same') && (row.clabe === clabe || row.clabe === second));
  assert.ok(inSame.length >= 2 && inSame.every(row => row.beneficiaryId === id('same-b') && row.beneficiaryFolio === 'B9C7U1'), 'accounts join the existing beneficiary');
  assert.equal((await beneficiariesOf('same')).filter(doc => doc.data().nombre.toUpperCase().startsWith('EUNICE')).length, 1);
  // Turning one account off keeps the beneficiary while another account is active; turning both off switches it off.
  await accounts.deactivatePersonalCommissionAccount.run({ auth, data: { accountId: two.accountId } });
  assert.equal((await beneficiariesOf('a')).length, before, 'still active with the first account');
  await accounts.deactivatePersonalCommissionAccount.run({ auth, data: { accountId: first.accountId } });
  assert.equal((await beneficiariesOf('a')).length, before - 1, 'off when no account is left');
  // Another account of the same person after everything was switched off: the card is visible again with its original folio.
  const third = clabeOf('03058090004908408');
  await accounts.createPersonalCommissionAccount.run({ auth, data: { ...input, beneficiaryName: 'EUNICE CALDERON', instrumentNumber: third } });
  const back = await beneficiariesOf('a');
  assert.equal(back.length, before, 'the card is active again');
  const revived = (await methods()).find(row => row.clientId === id('a') && row.clabe === third);
  assert.equal(revived.active, true);
  assert.equal(back.find(doc => doc.id === revived.beneficiaryId).data().beneficiaryFolio, 'B1C1U1', 'with its original folio');

  console.log('PASS internal beneficiaries emulator');
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
