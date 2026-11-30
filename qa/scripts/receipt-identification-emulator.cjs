const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const projectId = process.env.GCLOUD_PROJECT || '';
if (!projectId.startsWith('demo-')) throw Error('Demo project required');
for (const key of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST'])
  if (!/^127\.0\.0\.1:\d+$/.test(process.env[key] || '')) throw Error(`Local ${key} required`);
for (const protocol of ['http', 'https']) {
  const api = require(`node:${protocol}`), original = api.request;
  api.request = function (url, ...args) {
    const host = typeof url === 'string' || url instanceof URL ? new URL(url).hostname : String(url.hostname || url.host || '').split(':')[0];
    assert.ok(['127.0.0.1', 'localhost'].includes(host), 'External transport forbidden');
    return original.call(this, url, ...args);
  };
}
const admin = require('../../functions/node_modules/firebase-admin');
admin.initializeApp({ projectId, storageBucket: `${projectId}.appspot.com` });
const db = admin.firestore(), bucket = admin.storage().bucket();
const { identifyParsedReceipt, assertReceiptCreation, receiptRegisteredPatch } = require('../../functions/lib/modules/pagos/receiptIdentification.js');
const { parseReceiptText, parsePagoReceiptPdf } = require('../../functions/lib/modules/pagos/receiptPdfCallables.js');
const { receiptRegistrationReasons, matchReceiptIdentity } = require('../../functions/lib/modules/pagos/receiptIdentificationDomain.js');
const { initializeTestEnvironment, assertFails } = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc } = require('firebase/firestore');
const docs = require('../../functions/lib/modules/pagoDocuments/service.js');
const ts = require('typescript');
const ui = { exports: {} };
vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/lib/receiptAutomaticRegistration.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: ui.exports });
const { automaticReceiptPayload, automaticReceiptMissing } = ui.exports;
const reviewUi = { exports: {} };
vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/lib/automaticPaymentReview.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: reviewUi.exports });
const prefix = `receipt-${Date.now()}`, root = `${prefix}-root`, foreignRoot = `${prefix}-foreign`;
const actors = ['superadmin', 'admin', 'operador'].map(role => ({ uid: `${prefix}-${role}`, role, rootId: root }));
const clientId = `${prefix}-client`, companyId = `${prefix}-company`, dispatchId = `${prefix}-dispatch`, operation = `${prefix}-OP`.toUpperCase();
const body = ['Transferencia SPEI MXN', 'Estado: Aplicada', 'Ordenante: Cliente Prueba', 'RFC ordenante: ABC010101AB1',
  'Beneficiario: Empresa Prueba', 'RFC beneficiario: DEF020202CD2', 'Monto: $1,000.50', 'Fecha: 2026-09-27',
  'Referencia: 0123-abc-456', 'Concepto: factura 123e4567-e89b-12d3-a456-426614174000'].join('\n');
const bytes = Buffer.from(body), sha = createHash('sha256').update(bytes).digest('hex');
let checks = 0, env;
const check = (condition, message) => { assert.ok(condition, message); checks++; };
const denied = async (fn, message) => { await assert.rejects(fn, undefined, message); checks++; };
async function identify(overrides = {}, actor = actors[0], contentSha256 = sha) {
  return identifyParsedReceipt({ db, actor, receipt: { ...parseReceiptText(body), ...overrides }, contentSha256, operationTypeKey: operation });
}
async function main() {
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
  env = await initializeTestEnvironment({ projectId, firestore: { host, port: Number(port), rules: fs.readFileSync('firestore.rules', 'utf8') } });
  for (const actor of actors) await db.doc(`users/${actor.uid}`).set({ rootId: root, role: actor.role, active: true, modules: { pagos: { create: true } } });
  await db.doc(`clients/${clientId}`).set({ rootId: root, active: true, razonSocial: 'Cliente Prueba', rfc: 'ABC010101AB1', adminId: actors[1].uid, operadorId: actors[2].uid });
  await db.doc(`companies/${companyId}`).set({ rootId: root, active: true, razonSocial: 'Empresa Prueba', rfc: 'DEF020202CD2', despachoId: dispatchId });
  await db.doc(`despachos/${dispatchId}`).set({ rootId: root, active: true, iqEnabled: false });
  await db.doc(`operationTypes/${operation}`).set({ active: true, name: 'Operación sintética' });
  for (const actor of actors.slice(1)) await db.doc(`userCompanyAccess/${actor.uid}/companies/${companyId}`).set({ active: true });
  const parsed = parseReceiptText(body);
  check(parsed.payerRfc === 'ABC010101AB1' && parsed.beneficiaryRfc === 'DEF020202CD2', 'Multiline party RFCs never collapse');
  check(parsed.reference === '0123-abc-456' && parsed.concept.endsWith('123e4567-e89b-12d3-a456-426614174000'), 'Exact reference and concept preserved');
  check(parsed.amount === 1000.5 && receiptRegistrationReasons(parsed, operation).length === 0, 'Confirmed explicit receipt eligible');
  for (const [replace, expected] of [['$1,000', 1000], ['$1.000,50', 1000.5], ['$1,000.50', 1000.5], ['$100', 100]])
    check(parseReceiptText(body.replace('$1,000.50', replace)).amount === expected, 'Thousand and decimal formats retain magnitude');
  const ambiguousDate = parseReceiptText(body.replace('2026-09-27', '04/05/2026'));
  check(ambiguousDate.date === '2026-05-04' && ambiguousDate.dateVerified === false && receiptRegistrationReasons(ambiguousDate, operation, '2026-11-29').length === 0, 'Ambiguous generic date keeps its evidence and accepts the upload date');
  const operationDate = parseReceiptText(body.replace('Fecha: 2026-09-27', 'Fecha de operación: 04/05/2026'));
  check(operationDate.date === '2026-05-04' && operationDate.dateVerified === true && receiptRegistrationReasons(operationDate, operation).length === 0, 'Explicit operation date uses Mexican day/month order');
  const uploadedAt = new Date('2026-11-30T03:00:00Z');
  const missingDate = parseReceiptText(body.replace('Fecha: 2026-09-27\n', ''));
  const withoutDate = { db, actor: actors[0], receipt: missingDate, contentSha256: `${sha}-upload-date`, operationTypeKey: operation };
  const byUpload = await identifyParsedReceipt({ ...withoutDate, uploadedAt });
  check(missingDate.date === '' && missingDate.dateVerified === false && byUpload.status === 'READY' &&
    byUpload.uploadDateFallback === '2026-11-29' && byUpload.createPayload.fechaPago === '2026-11-29' &&
    byUpload.createPayload.receiptSemantic.paymentDateSource === 'RECEIPT_UPLOAD_DATE', 'Missing date uses Mexico City upload day without changing bank evidence');
  const dateRetry = await identifyParsedReceipt({ ...withoutDate, uploadedAt: new Date('2026-12-01T16:00:00Z') });
  check(dateRetry.createPayload.fechaPago === '2026-11-29', 'Revalidation preserves the first upload day');
  const manualDate = await identifyParsedReceipt({ ...withoutDate, receipt: { ...missingDate, date: '2026-11-28', dateVerified: true } });
  check(manualDate.createPayload.fechaPago === '2026-11-28' && !manualDate.uploadDateFallback, 'Confirmed date overrides the upload date');
  for (const [label, receipt] of [['ambiguous', ambiguousDate], ['invalid', parseReceiptText(body.replace('2026-09-27', '2026-02-31'))],
    ['conflicting', parseReceiptText(body.replace('Fecha: 2026-09-27', 'Fecha de operación: 2026-09-27\nFecha de operación: 2026-09-28'))]]) {
    const result = await identifyParsedReceipt({ ...withoutDate, receipt, contentSha256: `${sha}-${label}-upload`, uploadedAt });
    check(result.status === 'READY' && result.uploadDateFallback === '2026-11-29' &&
      result.createPayload.fechaPago === '2026-11-29' &&
      result.createPayload.receiptSemantic.paymentDateSource === 'RECEIPT_UPLOAD_DATE', `${label} date uses the upload day`);
  }
  for (const [text, reason] of [
    [body.replace('Monto: $1,000.50', 'Saldo disponible: $9,999.00'), 'INVALID_AMOUNT'],
    [body.replace('Monto: $1,000.50', 'Monto: $100\nMonto: $200'), 'INVALID_AMOUNT'],
    [body.replace('$1,000.50', '$1,00.50'), 'INVALID_AMOUNT'],
    [body.replace('Fecha: 2026-09-27', 'Fecha de operacion: 2026-09-27') + '\nFecha de operacion: 2026-09-28', 'MISSING_DATE'],
    [body.replace('2026-09-27', '2026-02-31'), 'MISSING_DATE'],
    [body + '\nRFC ordenante: GHI030303EF3', 'CONFLICTING_RFC'],
  ]) check(receiptRegistrationReasons(parseReceiptText(text), operation).includes(reason), reason);
  const usd = parseReceiptText(body.replace('SPEI MXN', 'SPEI USD MXN'));
  check(usd.currency === 'USD' && receiptRegistrationReasons(usd, operation).length === 0, 'A USD receipt registers in USD');
  const bare = parseReceiptText(body.replace('SPEI MXN', 'Pago'));
  check(bare.currency === 'MXN' && bare.paymentForm === '03', 'A receipt without currency or SPEI wording defaults to MXN transfer');
  check(parseReceiptText(body + '\nForma: CHEQUE').paymentForm === '02' && parseReceiptText(body + '\nDeposito en EFECTIVO').paymentForm === '01', 'Cheque and cash wording keep their payment form');
  check(parseReceiptText(body + '\nEstado: RECHAZADA').paymentForm === '03', 'A bank result never blanks the payment form');
  for (const text of [body.replace('Estado: Aplicada', 'Estado: Pendiente de autorización'), body.replace('Estado: Aplicada', 'Estado: Programada'),
    body.replace('Estado: Aplicada', ''), body.replace('Estado: Aplicada', 'Estado: No aplicada'),
    ...['No efectuada', 'No completada', 'No liquidada', 'Desconocido'].map(state => body + '\nResultado: ' + state)]) {
    const receipt = parseReceiptText(text);
    check(receipt.executionConfirmed === false, 'Unconfirmed execution remains evidence, never forged');
    check(receiptRegistrationReasons(receipt, operation).length === 0, 'Execution wording does not block registration before reconciliation');
  }
  const unlabelled = parseReceiptText(body.replace('Monto: $1,000.50', '$1,000.50'));
  check(unlabelled.amount === 1000.5 && unlabelled.amountVerified === false, 'Unique unlabelled amount retains low confidence');
  check(receiptRegistrationReasons(unlabelled, operation).length === 0, 'Low confidence alone does not block a valid pending registration');
  for (const actor of actors) {
    const result = await identify({}, actor);
    check(result.status === 'READY' && result.createPayload.clienteId === clientId && result.createPayload.companyId === companyId, `${actor.role} exact authorized identity`);
  }
  for (const [overrides, reason] of [
    [{ senderName: 'Cliente Parecido', payerRfc: 'ABC010101AB1' }, 'CLIENT_IDENTITY_NOT_CORROBORATED'],
    [{ beneficiaryName: 'Empresa Parecida', beneficiaryRfc: '' }, 'COMPANY_INSUFFICIENT_IDENTITY_SIGNALS'],
  ]) check((await identify(overrides)).reasons.includes(reason), reason);
  check((await identify({ amountVerified: false, executionConfirmed: false })).status === 'READY', 'Both advisory flags can remain false with exact authorized identities');
  const nameOnly = await identify({ payerRfc: '', account: '****1234', beneficiaryRfc: '', destinationAccount: '' });
  check(nameOnly.status === 'READY' && !!nameOnly.createPayload, 'Unique authorized names automatically propose registration without RFC or full account');
  check(nameOnly.verifiedMatches.client.id === clientId && nameOnly.verifiedMatches.company.id === companyId, 'Name-only suggestions remain visible for explicit selection');
  const legalClient = `${prefix}-legal-name-client`;
  await db.doc(`clients/${legalClient}`).set({ rootId: root, active: true, razonSocial: 'Comercial Demo S. de R.L. de C.V.', clienteNombre: 'Nombre Legacy Demo' });
  for (const senderName of ['Comercial Demo S de RL de CV', 'Nombre Legacy Demo']) {
    const legal = await identify({ senderName, payerRfc: '', account: '' });
    check(legal.status === 'READY' && legal.createPayload.clienteId === legalClient, 'Exact authorized legal suffix or legacy name resolves without invented RFC/account');
  }
  await db.doc(`clients/${legalClient}`).delete();
  const noName = await identify({ senderName: 'Unknown Ordering Party', payerRfc: '', account: '' });
  check(noName.status === 'REQUIRES_REVIEW' && !noName.createPayload, 'Unknown name still requires manual selection, never first catalog item');

  check(nameOnly.evidence.client.includes('NORMALIZED_NAME_EXACT') && !nameOnly.evidence.client.includes('RFC_EXACT'), 'Name-only evidence never claims RFC equality');
  const unknownNames = { ...parsed, senderName: 'Unknown Ordering Party', beneficiaryName: 'Unknown Beneficiary', payerRfc: '', beneficiaryRfc: '', account: '', destinationAccount: '' };
  const manual = await identifyParsedReceipt({ db, actor: actors[0], receipt: unknownNames, contentSha256: `${sha}-manual-catalog`, operationTypeKey: operation, selectedClientId: clientId, selectedCompanyId: companyId });
  check(manual.status === 'READY' && manual.createPayload.clienteId === clientId && manual.createPayload.companyId === companyId, 'Authorized manual catalog choice resolves absent OCR match');
  check(manual.evidence.client.includes('USER_SELECTED_AUTHORIZED_CATALOG_ENTRY') && !manual.evidence.client.includes('RFC_EXACT') && !manual.evidence.company.includes('FULL_ACCOUNT_EXACT'), 'Manual selection evidence stays honest');
  const deniedManualCompany = await identifyParsedReceipt({ db, actor: actors[0], receipt: unknownNames, contentSha256: `${sha}-manual-forged-company`, operationTypeKey: operation, selectedClientId: clientId, selectedCompanyId: 'foreign-company' });
  check(deniedManualCompany.reasons.includes('COMPANY_INVALID_SELECTION') && !deniedManualCompany.createPayload, 'Foreign or forged company selection rejected');

  await db.doc(`clients/${clientId}-duplicate`).set({ rootId: root, active: true, razonSocial: 'Cliente Prueba', rfc: 'ABC010101AB1' });
  check((await identify()).reasons.includes('CLIENT_MULTIPLE_CANDIDATES'), 'Duplicate catalog identity never auto selects');
  await db.doc(`clients/${clientId}-duplicate`).delete();
  await db.doc(`clients/${clientId}`).update({ active: false });
  check((await identify()).status === 'REQUIRES_REVIEW', 'Inactive client excluded');
  await db.doc(`clients/${clientId}`).update({ active: true });
  await db.doc(`userCompanyAccess/${actors[1].uid}/companies/${companyId}`).update({ active: false });
  check(!(await identify({}, actors[1])).candidates.company.some(row => row.id === companyId), 'Revoked company access excluded before matching');
  await db.doc(`userCompanyAccess/${actors[1].uid}/companies/${companyId}`).update({ active: true });
  check((await identify({}, { ...actors[0], rootId: foreignRoot })).status === 'REQUIRES_REVIEW', 'Foreign root cannot match local identities');
  await denied(() => parsePagoReceiptPdf.run({ data: {} }), 'Anonymous parser rejected');
  await db.doc(`users/${prefix}-inactive`).set({ rootId: root, role: 'admin', active: false });
  await denied(() => parsePagoReceiptPdf.run({ auth: { uid: `${prefix}-inactive` }, data: {} }), 'Inactive parser rejected before bytes/OCR');
  const ready = await identify();
  for (const actor of actors) {
    const clientDb = env.authenticatedContext(actor.uid).firestore();
    await assertFails(getDoc(doc(clientDb, 'pagoReceiptIdentifications', ready.id))); checks++;
    await assertFails(setDoc(doc(clientDb, 'pagoReceiptIdentifications', ready.id), { status: 'READY' })); checks++;
  }
  const conflicted = matchReceiptIdentity([{ id: 'one', rfc: 'ABC010101AB1', cuenta: '1234567890', name: 'Cliente Prueba' },
    { id: 'two', rfc: 'GHI030303EF3', cuenta: '9876543210', name: 'Cliente Prueba' }],
    { name: 'Cliente Prueba', rfc: 'ABC010101AB1', account: '9876543210' });
  check(conflicted.reasons.includes('CONFLICTING_SIGNALS'), 'RFC and full account pointing to different identities rejected');
  check(automaticReceiptPayload(ready, operation) === ready.createPayload, 'UI uses actual server proposal');
  check(!automaticReceiptPayload(ready, 'OTHER'), 'Changed operation needs server revalidation');
  check(!automaticReceiptPayload({ ...ready, status: 'REQUIRES_REVIEW' }, operation), 'Review cannot register');
  check(!automaticReceiptPayload({ ...ready, id: 'forged' }, operation), 'Malformed identification cannot register');
  check(automaticReceiptMissing({ ...ready, status: 'REQUIRES_REVIEW', reasons: ['AMOUNT_REQUIRES_REVIEW'], createPayload: null }, operation)[0].includes('importe'), 'Visible Spanish reason');
  check(reviewUi.exports.automaticPaymentReviewMessage({ status: 'REQUIRES_REVIEW', reason: 'AMOUNT_EXCEEDS_INVOICE' }).includes('saldo'), 'Automatic application exposes a human reason');
  check(!reviewUi.exports.automaticPaymentReviewMessage({ status: 'APPLIED' }), 'Completed application has no review badge');
  check(!reviewUi.exports.automaticPaymentReviewMessage({ status: 'REQUIRES_REVIEW', reason: 'internal-private-id' }).includes('internal-private-id'), 'Unknown internal identifiers never reach the badge');
  check(ready.verifiedMatches.client.id === clientId && ready.verifiedMatches.company.id === companyId, 'Authorized catalog identities prefilled');
  const incomplete = await identifyParsedReceipt({ db, actor: actors[0], receipt: parsed, contentSha256: `${sha}-incomplete` });
  check(incomplete.status === 'READY' && incomplete.resolvedOperationTypeKey === operation && incomplete.createPayload.operationTypeKey === operation, 'Unique active own catalog operation resolves automatically without inventing a default');
  const duplicateClient = `${prefix}-duplicate-client`;
  await db.doc(`clients/${duplicateClient}`).set({ rootId: root, active: true, razonSocial: 'Cliente Prueba', rfc: 'ABC010101AB1' });
  const ambiguous = await identify({}, actors[0], `${sha}-ambiguous`);
  check(ambiguous.reasons.includes('CLIENT_MULTIPLE_CANDIDATES') && ambiguous.candidates.client.length === 2 && !ambiguous.verifiedMatches.client, 'Ambiguous identities require explicit choice');
  const selected = await identifyParsedReceipt({ db, actor: actors[0], receipt: parsed, contentSha256: `${sha}-selected`, operationTypeKey: operation, selectedClientId: clientId });
  check(selected.status === 'READY' && selected.verifiedMatches.client.id === clientId, 'Explicit verified candidate resolves ambiguity');
  const forged = await identifyParsedReceipt({ db, actor: actors[0], receipt: parsed, contentSha256: `${sha}-forged`, operationTypeKey: operation, selectedClientId: `${prefix}-foreign` });
  check(forged.reasons.includes('CLIENT_INVALID_SELECTION') && !forged.createPayload, 'Arbitrary identity selection cannot create payment');
  const restricted = await identify({}, actors[2], `${sha}-restricted`);
  check(!restricted.candidates.client.some(row => row.id === duplicateClient), 'Unauthorized candidate never disclosed');
  await db.doc(`clients/${duplicateClient}`).delete();
  const analysisId = `${prefix}-analysis`;
  await db.doc(`pagoReceiptAnalyses/${analysisId}`).set({ rootId: root, correctionVersionsByActor: { [actors[0].uid]: 2 } });
  await assert.rejects(() => identifyParsedReceipt({ db, actor: actors[0], receipt: parsed, contentSha256: `${sha}-stale`, operationTypeKey: operation, analysisId, correctionVersion: 1 }), error => error.code === 'aborted'); checks++;
  check(!(await db.doc(`pagoReceiptIdentifications/${createHash('sha256').update([root, actors[0].uid, `${sha}-stale`].join('|')).digest('hex')}`).get()).exists, 'Stale correction cannot publish identification');
  const idRef = db.doc(`pagoReceiptIdentifications/${ready.id}`), snap = await idRef.get();
  for (const field of ['clienteId', 'companyId', 'despachoId', 'operationTypeKey', 'concepto', 'referencia', 'paymentForm'])
    check(assert.throws(() => assertReceiptCreation(snap, actors[0], { ...ready.createPayload, [field]: 'forged' })) === undefined, `Reject ${field} tamper`);
  await denied(async () => assertReceiptCreation(snap, { ...actors[0], rootId: foreignRoot }, ready.createPayload), 'Root mismatch rejected');
  await denied(async () => assertReceiptCreation(snap, actors[1], ready.createPayload), 'Actor mismatch rejected');
  await denied(async () => assertReceiptCreation(snap, actors[0], { ...ready.createPayload, montoTotal: 0.01 }), 'Amount tamper rejected');
  const pagoId = `${prefix}-pago`, pagoRef = db.doc(`pagos/${pagoId}`);
  const register = () => db.runTransaction(async tx => {
    assertReceiptCreation(await tx.get(idRef), actors[0], ready.createPayload);
    tx.set(pagoRef, { ...ready.createPayload, rootId: root, createdBy: actors[0].uid, actorUid: actors[0].uid, status: 'CONCILIACION_PENDIENTE', registrationSource: 'RECEIPT_AUTOMATIC' });
    tx.update(idRef, receiptRegisteredPatch(pagoId));
  });
  const outcomes = await Promise.allSettled([register(), register()]);
  check(outcomes.filter(row => row.status === 'fulfilled').length === 1, 'Concurrent registration consumes identification once');
  const pending = await identify();
  check(pending.status === 'REGISTERED' && pending.receiptPending && pending.pagoId === pagoId, 'Failed upload recoverable for same actor/root/bytes and canonical payment');
  check(!automaticReceiptPayload(pending, operation), 'Registered recovery never creates payment');
  const recoverWithoutOperation = await identifyParsedReceipt({ db, actor: actors[0], receipt: parseReceiptText(body), contentSha256: sha });
  check(recoverWithoutOperation.receiptPending && recoverWithoutOperation.pagoId === pagoId, 'New session recovers existing payment without inventing a new operation type');
  await pagoRef.update({ rootId: foreignRoot });
  check(!(await identify()).receiptPending, 'Recovery rejects changed payment scope');
  await pagoRef.update({ rootId: root });
  const request = data => ({ auth: { uid: actors[0].uid }, data });
  const init = async (payload = bytes) => {
    const upload = await docs.initPagoDocumentUploadCore(request({ pagoId, documentType: 'COMPROBANTE_PAGO', originalName: 'synthetic.txt', contentType: 'text/plain', sizeBytes: payload.length, sha256: sha }));
    await bucket.file(upload.storagePath).save(payload);
    return upload;
  };
  const bad = await init(Buffer.from('different bytes'));
  await denied(() => docs.finalizePagoDocumentUploadCore({ auth: { uid: `${prefix}-inactive` }, data: bad }), 'Inactive user cannot finalize receipt');
  await denied(() => docs.finalizePagoDocumentUploadCore(request(bad)), 'Client hash cannot authorize different actual bytes');
  check((await idRef.get()).get('stage') === 'REGISTERED_AWAITING_RECEIPT', 'Hash failure preserves awaiting stage');
  const first = await init(), second = await init();
  const finalized = await Promise.all([docs.finalizePagoDocumentUploadCore(request(first)), docs.finalizePagoDocumentUploadCore(request(second))]);
  const identification = await idRef.get(), canonicalId = identification.get('receiptUploadId');
  check(identification.get('stage') === 'RECEIPT_READY' && identification.get('receiptSha256') === sha, 'Receipt stage and server hash committed');
  check(finalized.every(row => row.uploadId === canonicalId), 'Concurrent identical uploads converge to single published receipt');
  const canonicalRef = db.doc(`uploads/${canonicalId}`), beforeUpload = await canonicalRef.get(), beforeId = await idRef.get();
  const eventsBefore = await db.collection('activityLog').where('rootId', '==', root).get();
  await docs.finalizePagoDocumentUploadCore(request({ uploadId: canonicalId }));
  check((await canonicalRef.get()).updateTime.isEqual(beforeUpload.updateTime) && (await idRef.get()).updateTime.isEqual(beforeId.updateTime), 'Finalize replay performs no writes');
  check((await db.collection('activityLog').where('rootId', '==', root).get()).size === eventsBefore.size, 'Finalize replay adds no audit log');
  check(!(await identify()).receiptPending, 'Complete receipt not recoverable as pending');
  const active = await db.collection('uploads').where('pagoId', '==', pagoId).where('active', '==', true).get();
  check(active.size === 1 && active.docs[0].get('version') === 1, 'One active receipt and one version after races');
  await idRef.update({ rootId: foreignRoot });
  await denied(() => docs.finalizePagoDocumentUploadCore(request({ uploadId: canonicalId })), 'Identification scope reread inside finalize transaction');
  console.log(JSON.stringify({ test: 'receipt-identification', checks, productionCalls: 0, result: 'PASS' }));
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { if (env) await env.cleanup(); await db.terminate(); await admin.app().delete(); });
