const assert = require('node:assert/strict');
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '') || !String(process.env.GCLOUD_PROJECT || '').startsWith('demo-')) throw Error('LOCAL_EMULATOR_REQUIRED');
const admin = require('../../functions/node_modules/firebase-admin');
admin.initializeApp({projectId: process.env.GCLOUD_PROJECT});
const db = admin.firestore();
global.fetch = async () => { throw Error('EXTERNAL_NETWORK_FORBIDDEN'); };
const domain = require('../../functions/lib/modules/paymentApplications/automaticDomain');
const automatic = require('../../functions/lib/modules/paymentApplications/automaticApplication');
const service = require('../../functions/lib/modules/paymentApplications/service');
const iq = require('../../functions/lib/modules/paymentApplications/callables');
const rootId = `automatic-${Date.now()}`;
let checks = 0;
function check(actual, expected, label) { assert.deepEqual(actual, expected, label); checks++; }
const payment = {rootId, clienteId: rootId, companyId: rootId, createdBy: rootId, adminId: rootId,
  automaticApplicationEligible: true, automaticApplicationRevision: 'ASTRA_V1', status: 'CONCILIADO',
  financialPostingStatus: 'POSTED', moneda: 'MXN', montoTotal: 58, montoDisponibleSolicitudes: 58, montoAplicadoSolicitudes: 0, referencia: 'PAGO S100C1U1E1'};
const invoice = {id: 'invoice-a', rootId, clienteId: rootId, companyId: rootId, createdBy: rootId, adminId: rootId,
  status: 'PROCESANDO', moneda: 'MXN', monto: 116, totalAbonado: 0, tipoFactura: 'PPD', folio: 'S100C1U1E1',
  facturaUuid: '11111111-1111-4111-8111-111111111111', facturaSerie: 'F', facturaFolio: '12345'};
const decide = (p = {}, rows = [invoice]) => domain.decideAutomaticPayment('payment', {...payment, ...p}, rows);

(async () => {
  check(decide().status, 'READY', 'partial exact match');
  check(decide().batch.totalAmount, 58, 'partial cents');
  check(decide({referencia: invoice.facturaUuid}).status, 'READY', 'full UUID');
  check(decide({referencia: 'Pago F-12345'}).status, 'READY', 'complete series and folio');
  check(decide({referencia: 'XS100C1U1E19'}).reason, 'NO_EXACT_INVOICE_REFERENCE', 'no substring');
  check(decide({referencia: ''}).reason, 'MISSING_INVOICE_REFERENCE', 'partial amount without reference is not identity');
  for (const referencia of ['FAC. 12345', 'FACTURA 12345', 'FAC12345', 'F12345', 'F-12345', 'FACT #12345', '12345', 'FAC 012345', 'MPIO DE SAN NICOLAS DE LOS GARZA, N.L./FAC. 12345/00260100261103000028091 4'])
    check(decide({referencia}).reason === 'EXACT_INVOICE_REFERENCE' && decide({referencia}).batch.totalAmount === 58, true, `folio without series: ${referencia}`);
  check(decide({referencia: 'Abono', concepto: 'FAC. 12345'}).status, 'READY', 'folio in the concept');
  check(domain.referencedInvoiceFolios('MPIO DE SAN NICOLAS DE LOS GARZA, N.L./FAC. 37388/00260100261103000028091 4'), ['37388'], 'only the marked folio is read from a bank concept');
  check(decide({referencia: 'FAC. 123458'}).reason, 'NO_EXACT_INVOICE_REFERENCE', 'a mistyped folio does not match');
  check(decide({referencia: 'REF 0012345678'}).reason, 'NO_EXACT_INVOICE_REFERENCE', 'a folio inside a longer number does not match');
  check(decide({referencia: 'PAGO 2025'}, [{...invoice, facturaFolio: '2025'}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'a bare year is not a folio');
  check(decide({referencia: 'FAC 2025'}, [{...invoice, facturaFolio: '2025'}]).status, 'READY', 'a marked year-like folio matches');
  check(decide({referencia: 'PAGO 123'}, [{...invoice, facturaFolio: '123'}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'a bare short number is not a folio');
  check(decide({referencia: 'F 123'}, [{...invoice, facturaFolio: '123'}]).status, 'READY', 'a marked short folio matches');
  const otherSeries = {...invoice, id: 'invoice-other-series', folio: 'S102C1U1E1', facturaSerie: 'A', facturaUuid: '55555555-5555-4555-8555-555555555555'};
  check(decide({referencia: 'FAC. 12345'}, [invoice, otherSeries]).reason, 'AMBIGUOUS_INVOICE_FOLIO', 'a folio shared by two series requires review');
  check(decide({referencia: 'FAC. 12345'}, [invoice, {...otherSeries, status: 'COMPLETADA', totalAbonado: 116}]).reason, 'AMBIGUOUS_INVOICE_FOLIO', 'a paid invoice with the same folio still makes it ambiguous');
  check(decide({referencia: 'A-12345'}, [invoice, otherSeries]).batch.applications[0].solicitudId, 'invoice-other-series', 'series and folio still choose one invoice');
  check(decide({referencia: 'FAC. 12345'}, [invoice, {...otherSeries, companyId: 'other'}]).status, 'READY', 'another company folio does not interfere');
  check(decide({referencia: 'FAC. 12345', montoTotal: 117, montoDisponibleSolicitudes: 117}).reason, 'AMOUNT_EXCEEDS_INVOICE', 'folio match keeps the overpayment guard');
  check(decide({referencia: 'FAC. 12345'}, [{...invoice, status: 'COMPLETADA', totalAbonado: 116}]).reason, 'INVOICE_NOT_PAYABLE', 'folio of a paid invoice requires review');
  check(decide({referencia: 'FAC. 12345'}, [{...invoice, facturamaEnvironment: 'SANDBOX'}]).reason, 'NON_PRODUCTION_INVOICE', 'folio match keeps the fiscal source guard');
  check(domain.decideAutomaticPayment('payment', {...payment, referencia: 'FAC. 99999'}, [invoice], {folioLookup: true}).reason, 'CANDIDATE_LIMIT', 'folio lookup without a match never falls back to amount');
  const october = {createdAt: new Date('2026-10-15T18:00:00Z')}, full = {montoTotal: 116, montoDisponibleSolicitudes: 116, paymentDateTimeLocal: '2026-10-20T12:00:00'};
  const amountInvoice = {...invoice, ...october, id: 'invoice-amount', folio: 'S200C1U1E1', facturaUuid: '44444444-4444-4444-8444-444444444444', facturaSerie: '', facturaFolio: ''};
  const byAmount = (p = {}, rows = [amountInvoice]) => decide({...full, referencia: 'TRANSFERENCIA 99999', ...p}, rows);
  check(byAmount().reason, 'EXACT_AMOUNT_SAME_MONTH', 'exact amount in the same month applies');
  check(byAmount().batch.totalAmount, 116, 'amount match applies the full payment');
  check(byAmount({referencia: ''}).reason, 'EXACT_AMOUNT_SAME_MONTH', 'amount match does not need a reference');
  check(byAmount({montoTotal: 116.01, montoDisponibleSolicitudes: 116.01}).reason, 'EXACT_AMOUNT_SAME_MONTH', 'a payment one cent above the balance matches');
  check(byAmount({montoTotal: 116.01, montoDisponibleSolicitudes: 116.01}).batch.totalAmount, 116, 'the one-cent match never applies more than the invoice balance');
  check(byAmount({montoTotal: 115.99, montoDisponibleSolicitudes: 115.99}).reason, 'EXACT_AMOUNT_SAME_MONTH', 'a payment one cent below the balance matches');
  check(byAmount({montoTotal: 115.99, montoDisponibleSolicitudes: 115.99}).batch.totalAmount, 115.99, 'the one-cent match applies only what was paid');
  check(byAmount({montoTotal: 115.98, montoDisponibleSolicitudes: 115.98}).reason, 'NO_EXACT_INVOICE_REFERENCE', 'two cents of difference does not match');
  check(byAmount({paymentDateTimeLocal: '2026-11-01T09:00:00'}).reason, 'NO_EXACT_INVOICE_REFERENCE', 'an unreferenced payment never lands on an earlier-month invoice');
  check(byAmount({referencia: 'PAGO', paymentDateTimeLocal: '2027-02-10T09:00:00'}).reason, 'NO_EXACT_INVOICE_REFERENCE', 'a payment that says only PAGO never lands on an old PPD invoice');
  check(byAmount({paymentDateTimeLocal: '2026-09-30T09:00:00'}).reason, 'NO_EXACT_INVOICE_REFERENCE', 'an invoice created after the payment month does not match');
  check(byAmount({paymentDateTimeLocal: '2026-11-01T09:00:00'}, [amountInvoice, {...amountInvoice, id: 'invoice-november', facturaUuid: '77777777-7777-4777-8777-777777777777', createdAt: new Date('2026-11-01T18:00:00Z')}]).batch.applications[0].solicitudId, 'invoice-november', 'only the invoice of the payment month is a candidate');
  check(byAmount({paymentDateTimeLocal: '2026-11-01T09:00:00'}, [{...amountInvoice, createdAt: undefined}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'an invoice without creation date is not an amount candidate');
  check(byAmount({paymentDateTimeLocal: '2026-10-31T12:00:00'}, [{...amountInvoice, createdAt: new Date('2026-10-01T06:30:00Z')}]).reason, 'EXACT_AMOUNT_SAME_MONTH', 'October 1 00:30 in Mexico City is October');
  check(byAmount({}, [{...amountInvoice, createdAt: new Date('2026-10-01T05:30:00Z')}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'September 30 23:30 in Mexico City is not October');
  check(byAmount({paymentDateTimeLocal: '2026-10-31T12:00:00'}, [{...amountInvoice, createdAt: new Date('2026-11-01T06:30:00Z')}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'November 1 00:30 in Mexico City is after an October payment');
  check(byAmount({}, [{...amountInvoice, createdAt: new Date('2026-11-01T05:30:00Z')}]).reason, 'EXACT_AMOUNT_SAME_MONTH', 'October 31 23:30 in Mexico City is still October');
  check(byAmount({paymentDateTimeLocal: null, createdAt: new Date('2026-10-28T20:00:00Z')}).reason, 'EXACT_AMOUNT_SAME_MONTH', 'payment creation month when no payment date');
  check(byAmount({}, [amountInvoice, {...amountInvoice, id: 'invoice-c', facturaUuid: '33333333-3333-4333-8333-333333333333'}]).reason, 'AMOUNT_MATCHES_MULTIPLE_INVOICES', 'two equal balances require review');
  check(byAmount({}, [amountInvoice, {...amountInvoice, id: 'invoice-c', facturaUuid: '33333333-3333-4333-8333-333333333333', facturamaEnvironment: 'SANDBOX'}]).reason, 'AMOUNT_MATCHES_MULTIPLE_INVOICES', 'an excluded fiscal source still makes the amount ambiguous');
  check(byAmount({}, [amountInvoice, {...amountInvoice, id: 'invoice-c', facturaUuid: '33333333-3333-4333-8333-333333333333', monto: 200}]).reason, 'EXACT_AMOUNT_SAME_MONTH', 'other balances do not interfere');
  check(byAmount({}, [{...amountInvoice, totalAbonado: 16}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'pending balance, not original amount, must match');
  check(byAmount({montoTotal: 100, montoDisponibleSolicitudes: 100}, [{...amountInvoice, totalAbonado: 16}]).reason, 'EXACT_AMOUNT_SAME_MONTH', 'payment matching the remaining balance applies');
  check(byAmount({}, [{...amountInvoice, facturamaEnvironment: 'SANDBOX'}]).reason, 'NON_PRODUCTION_INVOICE', 'amount match keeps the fiscal source guard');
  check(byAmount({}, [{...amountInvoice, status: 'CANCELADA'}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'cancelled invoice is not a candidate');
  check(byAmount({}, [{...amountInvoice, facturaUuid: ''}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'invoice without fiscal UUID waits');
  check(byAmount({}, [{...amountInvoice, companyId: 'other'}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'amount match keeps company scope');
  check(byAmount({}, [{...amountInvoice, clienteId: 'other'}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'amount match keeps client scope');
  check(byAmount({moneda: 'USD'}).reason, 'NO_EXACT_INVOICE_REFERENCE', 'amount match keeps currency');
  check(byAmount({}, [{...amountInvoice, moneda: undefined}]).reason, 'EXACT_AMOUNT_SAME_MONTH', 'invoice without currency is MXN');
  check(byAmount({moneda: 'USD'}, [{...amountInvoice, moneda: undefined}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'invoice without currency is not USD');
  check(decide({}, [{...invoice, moneda: undefined}]).status, 'READY', 'referenced invoice without currency is MXN');
  check(byAmount({referencia: invoice.folio}, [invoice, amountInvoice]).batch.applications[0].solicitudId, 'invoice-a', 'an exact reference is never overridden by amount');
  check(decide({automaticApplicationEligible: false}).status, 'WAITING', 'legacy excluded');
  check(decide({financialPostingStatus: 'PENDING'}).status, 'WAITING', 'posting required');
  check(decide({moneda: 'USD'}).reason, 'CURRENCY_MISMATCH', 'no currency conversion');
  check(decide({montoTotal: 117, montoDisponibleSolicitudes: 117}).reason, 'AMOUNT_EXCEEDS_INVOICE', 'no overpayment');
  check(decide({}, [{...invoice, rootId:'other'}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'root excluded');
  check(decide({}, [{...invoice, companyId:'other'}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'company excluded');
  check(decide({}, [{...invoice, clienteId:'other'}]).reason, 'NO_EXACT_INVOICE_REFERENCE', 'client excluded');
  check(decide({}, [{...invoice, status:'CANCELADA'}]).reason, 'INVOICE_NOT_PAYABLE', 'terminal protected');
  for (const source of [
    {facturamaEnvironment:'SANDBOX',facturamaAutoDraftStatus:'SANDBOX_ISSUED',facturaMetadataSource:'FACTURAMA_XML'},
    {facturamaEnvironment:'TEST'}, {facturamaAutoDraftStatus:'SANDBOX_ISSUED'}, {facturaUuidSandbox:invoice.facturaUuid},
  ]) check(decide({},[{...invoice,...source}]).reason,'NON_PRODUCTION_INVOICE','explicit non-production cannot reuse an inherited UUID');
  for (const source of [
    {facturamaEnvironment:'UNKNOWN'}, {facturaMetadataSource:'FACTURAMA_XML'},
    {facturaMetadataSource:'FACTURAMA_XML_RECONCILED',facturamaEnvironment:'PRODUCTION',facturamaAutoDraftStatus:'DRAFT'},
    {uuidCfdi:'22222222-2222-4222-8222-222222222222'},
  ]) check(decide({},[{...invoice,...source}]).reason,'AMBIGUOUS_INVOICE_FISCAL_SOURCE','contradictory fiscal metadata requires review');
  for (const source of [
    {facturaMetadataSource:'IQ_INVOICE_ZIP'}, {facturaMetadataSource:'FACTURA_XML'},
    {facturaMetadataSource:'FACTURAMA_XML',facturamaEnvironment:'PRODUCTION',facturamaAutoDraftStatus:'PRODUCTION_ISSUED'},
  ]) check(decide({},[{...invoice,...source}]).status,'READY','canonical production metadata remains eligible');
  const second = {...invoice, id:'invoice-b', folio:'S101C1U1E1', facturaUuid:'22222222-2222-4222-8222-222222222222'};
  const bothReference = `${invoice.folio} ${second.folio}`;
  check(decide({referencia:bothReference},[invoice,second]).reason, 'MULTIPLE_INVOICES_REQUIRE_ALLOCATION', 'ambiguous allocation');
  check(decide({referencia:bothReference,montoTotal:232,montoDisponibleSolicitudes:232},[invoice,second]).batch.applications.length, 2, 'exact multi-invoice sum');
  check(decide({referencia:bothReference,montoTotal:232,montoDisponibleSolicitudes:232},[invoice,{...second,facturamaEnvironment:'SANDBOX'}]).reason,'NON_PRODUCTION_INVOICE','never redistribute a mixed production/sandbox payment');
  check(decide({referencia:bothReference,montoTotal:232,montoDisponibleSolicitudes:232},[invoice,{...second,facturaUuid:invoice.facturaUuid}]).reason,'DUPLICATE_INVOICE_IDENTITY','duplicate fiscal UUID');
  check(decide({},Array.from({length:101},(_,i)=>({...invoice,id:String(i)}))).reason,'CANDIDATE_LIMIT','bounded scan');
  // Month boundary: an unreferenced pago may take the previous month's invoice created at most 5 days earlier.
  const boundaryPago = {referencia:'MBAN01002612010067660047', paymentDateTimeLocal:'2026-12-01T18:53:00', montoTotal:116, montoDisponibleSolicitudes:116};
  const nov = createdAt => ({...invoice, monto:116, createdAt});
  check(decide(boundaryPago,[nov('2026-12-01T01:32:19.088Z')]).reason,'EXACT_AMOUNT_SAME_MONTH','invoice of 30-nov 19:32 Mexico applies to a 1-dec payment');
  check(decide(boundaryPago,[nov('2026-11-27T01:00:00.000Z')]).status,'READY','exactly inside 5 days still applies');
  check(decide(boundaryPago,[nov('2026-11-25T12:00:00.000Z')]).status,'REQUIRES_REVIEW','older than 5 days stays in review');
  check(decide(boundaryPago,[nov('2026-10-30T12:00:00.000Z')]).status,'REQUIRES_REVIEW','two months back stays in review');
  check(decide(boundaryPago,[nov('2026-12-01T01:32:19.088Z'),{...nov('2026-12-01T20:00:00.000Z'),id:'other',facturaUuid:'22222222-2222-4222-8222-222222222222'}]).reason,'AMOUNT_MATCHES_MULTIPLE_INVOICES','a second exact match in the period needs review');
  check(decide({...boundaryPago,paymentDateTimeLocal:'2026-12-09T10:00:00'},[nov('2026-12-01T01:32:19.088Z')]).status,'REQUIRES_REVIEW','payment 9 days after the invoice stays in review');
  check(decide({...boundaryPago,referencia:'FAC. 99999'},[nov('2026-12-01T01:32:19.088Z')]).status,'READY','a reference that matches nothing still falls back to the amount rule');
  check(decide({...boundaryPago,paymentDateTimeLocal:'2027-01-02T10:00:00'},[nov('2026-12-30T20:00:00.000Z')]).status,'READY','December invoice for a January payment across the year');
  const iqPago = {...payment, iqPaymentApplicationAutomationEligible:true, iqDepositId:'123456', iqPaymentApplicationStatus:'PAY0_APPLIED_PENDING_IQ_PLAN', iqPaymentApplicationExecutionStatus:'NOT_EXECUTED'};
  check(iq.isPaymentApplicationAutomationCandidate(iqPago,rootId),true,'IQ clean plan');
  for(const status of ['SUCCEEDED','IN_PROGRESS','FAILED_SAFE','UNKNOWN_REVIEW_REQUIRED','REJECTED_REVIEW_REQUIRED']) check(iq.isPaymentApplicationAutomationCandidate({...iqPago,iqPaymentApplicationExecutionStatus:status},rootId),false,`IQ ${status} cannot repeat`);
  check(iq.isPaymentApplicationAutomationCandidate({...iqPago,iqPaymentApplicationAutomationFailureCount:3,iqPaymentApplicationAutomationFailureSource:iq.paymentApplicationAutomationSource(iqPago)},rootId),false,'bounded failures');

  await db.doc(`users/${rootId}`).set({rootId,role:'superadmin',active:true,userNumber:1,name:'Prueba'});
  await db.doc(`clients/${rootId}`).set({rootId,active:true,createdBy:rootId,adminId:rootId,clientNumber:1});
  await db.doc(`companies/${rootId}`).set({rootId,active:true,companyNumber:1});
  const actor = {uid:rootId,rootId,role:'superadmin',adminId:rootId,displayName:'Prueba',username:'prueba'};
  async function fixture(suffix, p = {}, rows = [invoice], receipt = true) {
    const pagoId = `${rootId}-${suffix}`;
    const clienteId = pagoId;
    await db.doc(`clients/${clienteId}`).set({rootId,active:true,createdBy:rootId,adminId:rootId,clientNumber:2});
    const pago = {...payment,clienteId,...p};
    await db.doc(`pagos/${pagoId}`).set(pago);
    const invoices=[];
    for(const row of rows) { const item = {...row,clienteId,id:`${pagoId}-${row.id}`}; await db.doc(`solicitudes/${item.id}`).set(item); invoices.push(item); }
    if(receipt) await db.doc(`uploads/${pagoId}`).set({rootId,pagoId,entityId:pagoId,entityType:'pagos',documentType:'COMPROBANTE_PAGO',status:'READY',active:true,storagePath:`roots/${rootId}/receipt.pdf`});
    return {pagoId,pago,invoices};
  }
  const one = await fixture('one');
  const results = await Promise.all([automatic.applyAutomaticPayment(one.pagoId),automatic.applyAutomaticPayment(one.pagoId)]);
  check(results.every(result=>result.status==='APPLIED'),true,'concurrent retry succeeds idempotently');
  check((await db.collection('pagoAplicaciones').where('pagoId','==',one.pagoId).get()).size,1,'one financial application');
  check((await db.doc(`solicitudes/${one.invoices[0].id}`).get()).get('totalAbonado'),58,'partial invoice balance');
  const applied = await db.doc(`pagos/${one.pagoId}`).get();
  check(applied.get('status'),'APLICADO_TOTAL','payment consumed once');
  check(applied.get('automaticApplication.status'),'APPLIED','status committed atomically');
  check((await automatic.applyAutomaticPayment(one.pagoId)).status,'WAITING','terminal payment no-op');
  assert(applied.updateTime.isEqual((await db.doc(`pagos/${one.pagoId}`).get()).updateTime)); checks++;
  const both = await fixture('multi',{referencia:bothReference,montoTotal:232,montoDisponibleSolicitudes:232},[invoice,second]);
  check((await automatic.applyAutomaticPayment(both.pagoId)).status,'APPLIED','multi transaction');
  check((await db.collection('pagoAplicaciones').where('pagoId','==',both.pagoId).get()).size,2,'two exact applications');
  const sandbox = await fixture('sandbox-retained-uuid',{},[{...invoice,facturamaEnvironment:'SANDBOX',facturamaAutoDraftStatus:'SANDBOX_ISSUED',facturaMetadataSource:'FACTURAMA_XML'}]);
  check((await automatic.applyAutomaticPayment(sandbox.pagoId)).reason,'NON_PRODUCTION_INVOICE','sandbox source does not post real payment');
  check((await db.collection('pagoAplicaciones').where('pagoId','==',sandbox.pagoId).get()).size,0,'sandbox leaves no financial application');
  check((await db.doc(`pagos/${sandbox.pagoId}`).get()).get('montoDisponibleSolicitudes'),58,'sandbox leaves payment balance unchanged');
  const correctedRef=db.doc(`solicitudes/${sandbox.invoices[0].id}`), beforeCorrection=await correctedRef.get();
  await correctedRef.update({facturamaEnvironment:'PRODUCTION',facturamaAutoDraftStatus:'PRODUCTION_ISSUED'});
  await automatic.applyPaymentsAutomaticallyOnInvoice.run({time:new Date().toISOString(),params:{solicitudId:correctedRef.id},data:{before:beforeCorrection,after:await correctedRef.get()}});
  check((await db.collection('pagoAplicaciones').where('pagoId','==',sandbox.pagoId).get()).size,1,'production source correction with unchanged UUID resumes review once');
  const fiscalRace = await fixture('fiscal-source-race');
  const fiscalDecision = domain.decideAutomaticPayment(fiscalRace.pagoId,fiscalRace.pago,fiscalRace.invoices);
  await db.doc(`solicitudes/${fiscalRace.invoices[0].id}`).update({facturamaEnvironment:'SANDBOX',facturamaAutoDraftStatus:'SANDBOX_ISSUED'});
  await assert.rejects(service.applyPaymentApplicationBatchAtomic({actor,batch:fiscalDecision.batch,automaticSourceDigest:fiscalDecision.sourceDigest}),error=>error.code==='failed-precondition'); checks++;
  check((await db.collection('pagoAplicaciones').where('pagoId','==',fiscalRace.pagoId).get()).size,0,'source change before transaction cannot apply sandbox invoice');
  const amount = await fixture('amount',{...full,referencia:'TRANSFERENCIA 99999'},[amountInvoice]);
  check((await automatic.applyAutomaticPayment(amount.pagoId)).status,'APPLIED','amount match uses the financial transaction');
  check((await db.doc(`solicitudes/${amount.invoices[0].id}`).get()).get('status'),'COMPLETADA','amount match settles the invoice');
  check((await db.doc(`pagos/${amount.pagoId}`).get()).get('status'),'APLICADO_TOTAL','amount match consumes the payment');
  check((await db.doc(`pagos/${amount.pagoId}`).get()).get('automaticApplication.reason'),'EXACT_AMOUNT_SAME_MONTH','amount match is recorded as such');
  const many = Array.from({length: 101}, (_, i) => ({...invoice, id: `bulk-${i}`, folio: `B${i}`, facturaFolio: String(50000 + i), facturaUuid: `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`}));
  const large = await fixture('large-client', {referencia: 'SPEI', concepto: 'MPIO/FAC. 012345/0026010026'}, [...many, invoice]);
  const largeResult = await automatic.applyAutomaticPayment(large.pagoId);
  check(largeResult.status, 'APPLIED', 'a client above the candidate scan is matched by folio');
  check((await db.collection('pagoAplicaciones').where('pagoId', '==', large.pagoId).get()).docs.map(doc => doc.get('solicitudId')), [`${large.pagoId}-invoice-a`], 'folio lookup applies only the named invoice');
  const largeUnknown = await fixture('large-client-unknown', {referencia: 'FAC. 99999'}, many);
  check((await automatic.applyAutomaticPayment(largeUnknown.pagoId)).reason, 'CANDIDATE_LIMIT', 'an unknown folio of a large client stays in review');
  const review = await fixture('review',{referencia:'TRANSFERENCIA BANCO 99999'});
  check((await automatic.applyAutomaticPayment(review.pagoId)).status,'REQUIRES_REVIEW','unmatched remains review');
  const reviewSnap = await db.doc(`pagos/${review.pagoId}`).get();
  await automatic.applyAutomaticPayment(review.pagoId);
  assert(reviewSnap.updateTime.isEqual((await db.doc(`pagos/${review.pagoId}`).get()).updateTime)); checks++;
  const missing = await fixture('missing-receipt',{},[invoice],false);
  check((await automatic.applyAutomaticPayment(missing.pagoId)).reason,'RECEIPT_NOT_READY','creation cannot precede receipt');
  const stale = await fixture('race');
  const decision = domain.decideAutomaticPayment(stale.pagoId,stale.pago,stale.invoices);
  await db.doc(`pagos/${stale.pagoId}`).update({referencia:'CAMBIO'});
  await assert.rejects(service.applyPaymentApplicationBatchAtomic({actor,batch:decision.batch,automaticSourceDigest:decision.sourceDigest}), error=>error.code==='failed-precondition'); checks++;
  check((await db.collection('pagoAplicaciones').where('pagoId','==',stale.pagoId).get()).size,0,'stale source creates nothing');
  const disabled = await fixture('inactive');
  await db.doc(`users/${rootId}`).update({active:false});
  check((await automatic.applyAutomaticPayment(disabled.pagoId)).status,'REQUIRES_REVIEW','revoked actor stopped');
  check((await db.collection('pagoAplicaciones').where('pagoId','==',disabled.pagoId).get()).size,0,'revocation no balance mutation');
  await db.doc(`users/${rootId}`).update({active:true});
  await db.doc(`pagos/${rootId}-iq`).set(iqPago);
  check((await iq.continuePaymentApplicationImmediately(`${rootId}-iq`)).action,'PAUSED','missing IQ configuration no dispatch');
  await db.doc(`iqIntegrationConfigs/${rootId}`).set({enabled:false,automation:{aplicacionPagos:true}});
  check((await iq.continuePaymentApplicationImmediately(`${rootId}-iq`)).action,'PAUSED','IQ master gate');
  await db.doc(`iqIntegrationConfigs/${rootId}`).set({enabled:true,automation:{aplicacionPagos:false}});
  check((await iq.continuePaymentApplicationImmediately(`${rootId}-iq`)).action,'PAUSED','payment application flow gate');
  await db.doc(`iqIntegrationConfigs/${rootId}`).set({enabled:true,automation:{aplicacionPagos:true}});
  check((await iq.continuePaymentApplicationImmediately(`${rootId}-iq`)).action!=='PAUSED',true,'operating window does not pause payment application');
  check((await db.collection('paymentComplementJobs').get()).size,0,'REP never invoked by local application');
  const late = await fixture('late-invoice',{...full,referencia:'TRANSFERENCIA 99999'},[]);
  check((await automatic.applyAutomaticPayment(late.pagoId)).status,'REQUIRES_REVIEW','pago before its invoice waits in review');
  await db.doc(`solicitudes/${late.pagoId}-late`).set({...amountInvoice,clienteId:late.pago.clienteId,id:`${late.pagoId}-late`});
  const reevaluated = await automatic.reevaluatePaymentsInReview();
  check(reevaluated.applied >= 1 && reevaluated.failed === 0, true, 'daily re-evaluation applies pagos whose invoice arrived later');
  check((await db.collection('pagoAplicaciones').where('pagoId','==',late.pagoId).get()).size,1,'late invoice applied once through the financial transaction');
  check((await db.collection('pagoAplicaciones').where('pagoId','==',review.pagoId).get()).size,0,'an unmatched pago stays in review after re-evaluation');
  check((await automatic.reevaluatePaymentsInReview()).applied,0,'a second run applies nothing new');
  console.log(JSON.stringify({ok:true,checks,concurrency:'PASS',financialTransaction:'PASS',scope:'PASS',ambiguousCases:'REVIEW',externalActions:0}));
})().then(()=>process.exit(0)).catch(error=>{console.error(error);process.exit(1);});
