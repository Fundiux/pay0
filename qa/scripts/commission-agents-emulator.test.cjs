'use strict';
// Emulator test: who manages a client's commission agents, per-client terms, and the receipt block by account number.
//   node scripts/run-firebase-clean-env.mjs emulators:exec --config firebase.emulator-tests.json --project demo-pay0 \
//     --only auth,firestore "node qa/scripts/commission-agents-emulator.test.cjs"
const assert = require('node:assert/strict');
assert.match(process.env.GCLOUD_PROJECT || '', /^demo-/, 'demo project required');
assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^127\.0\.0\.1:\d+$/, 'loopback Firestore emulator required');
global.fetch = async () => { throw Error('EXTERNAL_NETWORK_FORBIDDEN'); };
process.env.COMMISSION_ACCOUNT_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

const admin = require('../../functions/node_modules/firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
const lib = '../../functions/lib/modules/';
const { manageClientCommissionAgents } = require(lib + 'commissionAgents/callables.js');
const { sendGateBlock } = require(lib + 'documentDelivery/whatsappUserSendGate.js');

const run = `agents-${Date.now()}`, rootId = `${run}-root`;
const uid = name => `${run}-${name}`;
const clabe = '012345678901234567';

(async () => {
  const users = { super: { role: 'superadmin' }, admin: { role: 'admin' }, creator: { role: 'operador', adminId: uid('admin') }, otherAdmin: { role: 'admin' }, otherOperator: { role: 'operador', adminId: uid('admin') } };
  for (const [name, data] of Object.entries(users)) await db.doc(`users/${uid(name)}`).set({ rootId, active: true, ...data });
  const client = async (id, createdBy) => { await db.doc(`clients/${id}`).set({ rootId, createdBy, adminId: uid('admin'), name: id }); return id; };
  const one = await client(uid('client-one'), uid('creator')), two = await client(uid('client-two'), uid('creator')), foreign = await client(uid('client-foreign'), uid('otherAdmin'));
  const call = (who, clientId, data) => manageClientCommissionAgents.run({ auth: { uid: uid(who) }, data: { clientId, ...data } });

  // The creator, the user the creator depends on and the superadmin; nobody else.
  for (const who of ['creator', 'admin', 'super']) assert.deepEqual((await call(who, one, { action: 'GET' })).agents, []);
  for (const who of ['otherAdmin', 'otherOperator']) await assert.rejects(() => call(who, one, { action: 'GET' }), e => e.code === 'permission-denied');
  await assert.rejects(() => call('creator', foreign, { action: 'GET' }), e => e.code === 'permission-denied');

  const [agent] = (await call('creator', one, { action: 'SAVE_AGENT', name: 'Comisionista Uno' })).agents;
  assert.equal(agent.assigned, null);
  // Terms are per client.
  await call('creator', one, { action: 'ASSIGN', agentId: agent.agentId, percent: 2.5, base: 'SUBTOTAL' });
  await call('admin', two, { action: 'ASSIGN', agentId: agent.agentId, percent: 4, base: 'TOTAL' });
  assert.deepEqual((await call('creator', one, { action: 'GET' })).agents[0].assigned, { percent: 2.5, base: 'SUBTOTAL' });
  assert.deepEqual((await call('creator', two, { action: 'GET' })).agents[0].assigned, { percent: 4, base: 'TOTAL' });
  for (const bad of [{ percent: 0, base: 'TOTAL' }, { percent: 101, base: 'TOTAL' }, { percent: 1.234, base: 'TOTAL' }, { percent: 2, base: 'OTRO' }]) {
    await assert.rejects(() => call('creator', one, { action: 'ASSIGN', agentId: agent.agentId, ...bad }), e => e.code === 'invalid-argument');
  }
  // Another user's client never offers nor accepts this agent.
  assert.deepEqual((await call('otherAdmin', foreign, { action: 'GET' })).agents, []);
  await assert.rejects(() => call('super', foreign, { action: 'ASSIGN', agentId: agent.agentId, percent: 1, base: 'TOTAL' }), e => e.code === 'not-found');

  // An ordinary beneficiary registered before the agent, under a client of ANOTHER user.
  await db.doc(`clientBeneficiaryMethods/${uid('method')}`).set({ rootId, clientId: foreign, clabe, destinationKind: 'CLABE' });
  const dispersion = async (id, data) => { await db.doc(`clientDispersions/${uid(id)}`).set({ rootId, clientId: foreign, ...data }); return uid(id); };
  const byMethod = await dispersion('by-method', { methodId: uid('method'), destinationKind: 'CLABE' });
  const byNumber = await dispersion('by-number', { clientId: one, clabe, destinationKind: 'CLABE' });
  const other = await dispersion('other-account', { clientId: one, clabe: '012345678901234999', destinationKind: 'CLABE' });
  const cash = await dispersion('cash', { clientId: one, destinationKind: 'EFECTIVO' });
  const unreadable = await dispersion('unreadable', { clientId: one, destinationKind: 'CLABE' });
  const config = { userSendEnabled: { [uid('admin')]: true, [uid('otherAdmin')]: true, [uid('creator')]: true } };
  const reason = async id => (await sendGateBlock(db, ref => ref.get(), config, { sourceType: 'DISPERSION_COMPROBANTE', sourceId: id, clienteId: one }))?.reason || null;
  assert.equal(await reason(byMethod), null);

  const account = { action: 'ADD_ACCOUNT', agentId: agent.agentId, instrumentType: 'CLABE', instrumentNumber: clabe, bankName: 'Banco', beneficiaryName: 'Comisionista Uno' };
  const view = await call('creator', one, account);
  assert.deepEqual(view.agents[0].accounts.map(row => row.last4), ['4567']);
  assert.ok(!JSON.stringify(view).includes(clabe), 'the full number never leaves the server');
  const stored = (await db.collection('commissionAgentAccounts').where('rootId', '==', rootId).get()).docs;
  assert.ok(!JSON.stringify(stored.map(doc => doc.data())).includes(clabe), 'the number is stored encrypted');
  assert.equal(await reason(byMethod), 'COMMISSION_ACCOUNT_RECEIPT');
  assert.equal(await reason(byNumber), 'COMMISSION_ACCOUNT_RECEIPT');
  assert.equal(await reason(unreadable), null, 'without a readable number the receipt follows its normal course');
  assert.equal(await reason(other), null);
  assert.equal(await reason(cash), null, 'cash is always the client\'s');
  // Removing the agent from the client keeps the protection.
  await call('creator', one, { action: 'UNASSIGN', agentId: agent.agentId });
  assert.equal(await reason(byNumber), 'COMMISSION_ACCOUNT_RECEIPT');
  // The block lives while any agent holds the number.
  const second = (await call('creator', one, { action: 'SAVE_AGENT', name: 'Comisionista Dos' })).agents.find(row => row.name === 'Comisionista Dos');
  await call('creator', one, { ...account, agentId: second.agentId });
  const { accountKey } = view.agents[0].accounts[0];
  await call('creator', one, { action: 'REMOVE_ACCOUNT', agentId: agent.agentId, accountKey });
  assert.equal(await reason(byNumber), 'COMMISSION_ACCOUNT_RECEIPT');
  await assert.rejects(() => call('otherOperator', one, { action: 'REMOVE_ACCOUNT', agentId: second.agentId, accountKey }));
  await call('super', one, { action: 'REMOVE_ACCOUNT', agentId: second.agentId, accountKey });
  assert.equal(await reason(byNumber), null);
  assert.ok((await db.collection('pay0ActivityLog').where('rootId', '==', rootId).where('event', '==', 'COMISIONISTA_CUENTA_AGREGADA').get()).size >= 2);
  // Simulation: read only, per client terms, only posted payments; TOTAL uses the gross amount, SUBTOTAL needs a subtotal base.
  const pay = async (id, status, posting, gross, base, despachoBase) => {
    await db.doc(`pagos/${uid(id)}`).set({ rootId, clienteId: two, status, financialPostingStatus: posting, financialSnapshotId: uid(`snap-${id}`) });
    await db.doc(`paymentFinancialSnapshots/${uid(`snap-${id}`)}`).set({ rootId, clienteId: two, pagoId: uid(id), grossAmount: gross, baseAmount: base,
      assignmentSnapshot: { despachoCost: { calculationBaseType: despachoBase } }, createdAt: admin.firestore.Timestamp.now() });
  };
  await pay('p-ok', 'CONCILIADO', 'POSTED', 11600, 10000, 'TOTAL');
  await pay('p-pending', 'PENDIENTE', 'NONE', 5000, 4000, 'TOTAL');
  const before = (await db.collection('pagos').get()).size;
  const sim = await call('creator', two, { action: 'SIMULATE' });
  assert.equal(sim.payments.length, 1, 'only posted payments');
  assert.equal(sim.payments[0].lines[0].commission, 464, '4% of the total 11600');
  assert.deepEqual(sim.totals.map(row => row.commission), [464]);
  await call('admin', one, { action: 'ASSIGN', agentId: agent.agentId, percent: 2.5, base: 'SUBTOTAL' });
  assert.equal(sim.payments[0].lines.length, 1);
  assert.equal((await db.collection('pagos').get()).size, before, 'the simulation writes nothing');
  await assert.rejects(() => call('otherOperator', two, { action: 'SIMULATE' }), e => e.code === 'permission-denied');
  console.log(JSON.stringify({ status: 'PASS', test: 'commission-agents', emulator: true }));
  process.exit(0);
})().catch(error => { console.error(error.stack || error); process.exit(1); });
