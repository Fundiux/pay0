const assert = require('node:assert/strict');
const domain = require('../../functions/lib/modules/paymentApplications/automaticDomain');
let checks = 0; const check = (a, e, l) => { assert.deepEqual(a, e, l); checks++; };
const root = 'r', mk = (id, pending, extra = {}) => ({ id, rootId: root, clienteId: 'c', companyId: 'e', status: 'PROCESANDO', moneda: 'MXN', monto: pending, totalAbonado: 0,
  folio: id, facturaUuid: `${String(id.length).padStart(8, '1')}-1111-4111-8111-111111111111`, facturaSerie: 'F', facturaFolio: id, createdAt: new Date('2026-11-20T18:00:00Z'), ...extra });
const pago = (extra = {}) => ({ rootId: root, clienteId: 'c', companyId: 'e', createdBy: 'u', automaticApplicationEligible: true, automaticApplicationRevision: 'ASTRA_V1', status: 'CONCILIADO',
  financialPostingStatus: 'POSTED', moneda: 'MXN', montoTotal: 1000, montoDisponibleSolicitudes: 1000, montoAplicadoSolicitudes: 0, referencia: '5008077', paymentDateTimeLocal: '2026-11-26T10:00', createdAt: new Date('2026-11-26T16:00:00Z'), ...extra });
const d = (rows, p = pago(), o = { periodScan: true }) => domain.decideAutomaticPayment('p', p, rows, o);
const many = Array.from({ length: 150 }, (_, i) => mk(`x${i}`, 5000 + i));
check(d([mk('a1', 1000)]).status, 'READY', 'unique exact amount applies');
check(d([mk('a1', 1000)]).reason, 'EXACT_AMOUNT_SAME_MONTH', 'reason');
check(d([mk('a1', 1000.01)]).status, 'REQUIRES_REVIEW', 'one cent off is not exact in the period scan');
check(domain.decideAutomaticPayment('p', pago(), [mk('a1', 1000.01)]).status, 'READY', 'normal path keeps its one cent tolerance');
check(d([mk('a1', 1000), mk('b2', 1000)]).reason, 'AMOUNT_MATCHES_MULTIPLE_INVOICES', 'two exact amounts stay in review');
check(d([mk('a1', 1000, { createdAt: new Date('2026-08-10T18:00:00Z') })]).status, 'REQUIRES_REVIEW', 'old invoice never matches');
check(domain.decideAutomaticPayment('p', pago(), many).reason, 'CANDIDATE_LIMIT', 'without the scan a big client stays blocked');
check(domain.decideAutomaticPayment('p', pago(), [mk('a1', 1000)], { folioLookup: true }).reason, 'CANDIDATE_LIMIT', 'folio lookup alone never falls back to amount');
check(domain.periodScanStart(pago()).toISOString(), '2026-09-30T00:00:00.000Z', 'scan starts the day before the previous month');
console.log(`OK ${checks} checks`);
