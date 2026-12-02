'use strict';
// Issue-date rules: suggestion from the OC date, the 72 h window, today before noon, and the OC FECHA parsing.
//   cd functions && npm run build && cd .. && node qa/scripts/facturama-issue-date.test.cjs
const assert = require('node:assert/strict');
const lib = '../../functions/lib/modules/';
const { suggestIssueDate, mexicoToday } = require(lib + 'facturama/issueDateSuggestion.js');
const { trostreIssueDate } = require(lib + 'facturama/issueDate.js');
const { parseOcDate } = require(lib + 'solicitudDocuments/service.js');

const at = (iso) => Date.parse(iso); // instants; Mexico is UTC-6
const noon30 = at('2026-11-30T18:00:00Z'); // 30/11 12:00 Mexico
const dec1Morning = at('2026-12-01T14:00:00Z'); // 1/12 08:00 Mexico, before noon

assert.equal(mexicoToday(at('2026-12-01T03:00:00Z')), '2026-11-30', 'late evening Mexico is still the previous day');
assert.deepEqual(suggestIssueDate('2026-11-30', dec1Morning), { date: '2026-11-30', notice: '' }, 'OC date inside 72 h');
assert.deepEqual(suggestIssueDate('2026-12-01', dec1Morning), { date: '2026-12-01', notice: '' }, 'OC dated today');
assert.deepEqual(suggestIssueDate('', dec1Morning), { date: '2026-12-01', notice: '' }, 'no OC date: today, silently');
assert.deepEqual(suggestIssueDate('basura', dec1Morning), { date: '2026-12-01', notice: '' });
const old = suggestIssueDate('2026-11-20', dec1Morning);
assert.equal(old.date, '2026-12-01'); assert.match(old.notice, /72 horas/);
const future = suggestIssueDate('2026-12-05', dec1Morning);
assert.equal(future.date, '2026-12-01'); assert.match(future.notice, /futura/);
assert.equal(suggestIssueDate('2026-02-31', dec1Morning).date, '2026-12-01', 'impossible date');

// The server accepts what the page proposes, including today before noon (dated with the current Mexico time).
assert.equal(trostreIssueDate('2026-11-30', dec1Morning), '2026-11-30T12:00:00');
assert.match(trostreIssueDate('2026-12-01', dec1Morning), /^2026-12-01T07:59:00$/);
assert.equal(trostreIssueDate('2026-12-01', at('2026-12-01T19:00:00Z')), '2026-12-01T12:00:00', 'after noon keeps noon');
assert.throws(() => trostreIssueDate('2026-12-02', dec1Morning), /futura/);
assert.throws(() => trostreIssueDate('2026-11-20', dec1Morning), /72 horas/);
assert.throws(() => trostreIssueDate('30/11/2026', dec1Morning), /inválida/);
void noon30;

// FECHA of the OC: dd/mm/yyyy, ISO and Excel serial numbers (46356 = 30/11/2026).
assert.equal(parseOcDate('30/11/2026'), '2026-11-30');
assert.equal(parseOcDate('1/12/26'), '2026-12-01');
assert.equal(parseOcDate('30-11-2026'), '2026-11-30');
assert.equal(parseOcDate('2026-11-30'), '2026-11-30');
assert.equal(parseOcDate('46356'), '2026-11-30');
assert.equal(parseOcDate('46356.5'), '2026-11-30');
assert.equal(parseOcDate('31/02/2026'), '');
assert.equal(parseOcDate(''), '');
console.log(JSON.stringify({ status: 'PASS', test: 'facturama-issue-date' }));
