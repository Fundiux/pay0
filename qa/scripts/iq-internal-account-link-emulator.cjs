'use strict';
// One account, many client copies: IQ is asked once per catalog and every copy gets the link. IQ is faked.
const assert = require('node:assert/strict');
assert.match(process.env.GCLOUD_PROJECT || '', /^demo-/, 'demo project required');
assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^127\.0\.0\.1:\d+$/, 'loopback Firestore emulator required');
global.fetch = async () => { throw Error('EXTERNAL_NETWORK_FORBIDDEN'); };
const admin = require('../../functions/node_modules/firebase-admin');
if (!admin.apps.length) admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
const lib = '../../functions/lib/modules/beneficiaries/';
const { linkInternalMethod, iqAnswersToShare } = require(lib + 'iqInternalAccountLink.js');
const { methodAccountRef } = require(lib + 'iqCatalogDomain.js');

const rootId = `ia-${Date.now()}`, clabe = '030580900049084062', key = methodAccountRef({ clabe }).key;
const calls = [];
const ports = Object.fromEntries(['liveLookup', 'create', 'findExisting'].map(name => [name, async ctx => {
  calls.push(`${name}:${ctx.catalog}`);
  if (name === 'liveLookup') return { found: true, iqBeneficiaryId: 500, iqAccountId: 900, iqBeneficiaryName: 'EUNICE' };
  throw Error('UNEXPECTED_' + name);
}]));

(async () => {
  await db.doc(`iqCredentialProfiles/${rootId}-rr`).set({ rootId, alias: 'RR', associatedName: 'RR', active: true });
  await db.doc(`iqCredentialProfiles/${rootId}-el`).set({ rootId, alias: 'PAY0', associatedName: 'ELIUT', active: true });
  await db.doc(`iqIntegrationConfigs/${rootId}`).set({ enabled: true });
  const copy = async (name, profile) => {
    const clientId = `${rootId}-${name}`, id = `${rootId}-m-${name}`;
    // Like the imported clients: a link with neither alias nor associate id.
    await db.doc(`clients/${clientId}`).set({ rootId, ...(profile ? { iqLinksByProfile: { [`${rootId}-${profile}`]: { status: 'LINKED', clientId: '1', profileId: `${rootId}-${profile}` } } } : {}) });
    await db.doc(`clientBeneficiaries/${id}-b`).set({ rootId, clientId, nombre: 'EUNICE' });
    await db.doc(`clientBeneficiaryMethods/${id}`).set({ rootId, clientId, beneficiaryId: `${id}-b`, clabe, active: true, internalAccount: true, internalAccountId: `${rootId}-acct` });
    return id;
  };
  const entries = async id => (await db.doc(`clientBeneficiaryMethods/${id}`).get()).data().iqLinksByCatalog || {};
  const ids = [];
  for (const name of ['a', 'b', 'c']) ids.push(await copy(name, 'rr'));
  const unlinked = await copy('none');
  const all = [...ids, unlinked];

  // Nothing known: only one copy goes to IQ, even when all of them start at once.
  await Promise.all(all.map(methodId => linkInternalMethod({ methodId, ports })));
  assert.equal(calls.length, 1, calls.join());
  for (const id of all) assert.equal((await entries(id))['iq-group-rr']?.iqAccountId, 900, id);
  const sources = await Promise.all(all.map(async id => (await entries(id))['iq-group-rr'].source));
  assert.equal(sources.filter(source => source === 'LIVE_LOOKUP').length, 1);
  assert.equal(iqAnswersToShare({ iqLinksByCatalog: { 'iq-group-rr': { status: 'LINKED', source: 'PROPAGATED' } } }), '');

  // A copy added later takes the link without asking IQ.
  const later = await copy('later', 'rr');
  await linkInternalMethod({ methodId: later, ports });
  assert.equal((await entries(later))['iq-group-rr'].source, 'PROPAGATED');
  assert.equal(calls.length, 1);

  // Known by the catalog: no copy asks IQ.
  await db.doc(`iqBeneficiaryCatalog/${rootId}-row`).set({ rootId, catalog: 'iq-group-pay0', key, partnerId: 245, beneficiaryId: 7, accountId: 8, beneficiaryName: 'EUNICE', conciliationStatus: 'Conciliado' });
  const eliut = await copy('eliut', 'el');
  await linkInternalMethod({ methodId: eliut, ports });
  assert.equal((await entries(eliut))['iq-group-pay0'].iqAccountId, 8);
  assert.equal(calls.length, 1);
  console.log('PASS iq internal account link: one IQ request for every copy');
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
