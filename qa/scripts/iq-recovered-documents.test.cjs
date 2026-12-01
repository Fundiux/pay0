// Pure checks of how invoices and receipts of records recovered from IQ are searched. Run after the Functions build.
const assert = require("node:assert/strict");
const path = require("node:path");
const lib = (file) => require(path.resolve(__dirname, "../../functions/lib/modules", file));
const queue = lib("iq/recoveredInvoiceQueue.js");
const { selectDueInvoiceJobs } = lib("iq/invoiceQueueSelection.js");
const receipts = lib("dispersionDocuments/iqReceiptAutoDomain.js");

let checks = 0;
const eq = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };
const now = Date.UTC(2026, 11, 1);

// One user's old backlog does not hold back the other's.
const old = Array.from({ length: 150 }, (_, i) => ({ id: `e${i}`, recovered: true, inWindow: false, nextRunAtMs: now - 10_000 + i, lane: "ELIUT" }));
const fresh = Array.from({ length: 30 }, (_, i) => ({ id: `r${i}`, recovered: true, inWindow: false, nextRunAtMs: now - 100 + i, lane: "RR" }));
const picked = selectDueInvoiceJobs([...old, ...fresh], now, { own: 30, recovered: 20 });
eq([picked.filter((job) => job.lane === "RR").length, picked.filter((job) => job.lane === "ELIUT").length], [10, 10]);
eq(selectDueInvoiceJobs([...old.slice(0, 3), ...fresh], now, { own: 30, recovered: 20 }).filter((job) => job.lane === "RR").length, 17, "unused turns go to the other user");
eq(queue.takeEvenly(["a1", "a2", "a3", "b1"], (value) => value[0], 3), ["a1", "b1", "a2"]);
eq(queue.takeEvenly([], () => "", 5), []);

// "No invoice": once a day, then review.
eq(queue.isNoInvoiceAnswer('IQ factura metadata devolvio HTTP 400: {"errors":["Invoice La solicitud no tiene factura"]}'), true);
eq(queue.isNoInvoiceAnswer("IQ_INVOICE_TOTAL_MISMATCH"), false);
eq(queue.noInvoiceDecision(0, now), { answers: 1, review: false, nextRunAtMs: now + 86_400_000 });
eq(queue.noInvoiceDecision(6, now), { answers: 7, review: true, nextRunAtMs: null });

// Receipts: a recovered dispersion from 2025 is searched in the backlog pass, not by the recent one.
const dispersion = { rootId: "root", iqGenerationStatus: "IQ_GENERADA", iqDispersionFolio: "12345", iqGenerationUpdatedAt: Date.UTC(2025, 5, 1) };
eq(receipts.decideReceiptAuto(dispersion, "root", now).action, "SKIP");
eq(receipts.decideReceiptBacklog(dispersion, "root", now).action, "CHECK");
eq(receipts.decideReceiptBacklog({ ...dispersion, iqGenerationUpdatedAt: now - 1000 }, "root", now).action, "SKIP", "recent ones stay in the recent pass");
for (const extra of [{ iqReceiptStatus: "READY" }, { iqReceiptAutoStatus: "EXPIRED" }, { iqReceiptAutoStatus: "REVIEW" }, { deleted: true }, { iqReceiptAutoNextCheckAt: now + 1000 }, { rootId: "other" }]) {
  eq(receipts.decideReceiptBacklog({ ...dispersion, ...extra }, "root", now).action, "SKIP");
}
eq(receipts.RECEIPT_BACKLOG_ADMISSION_CEILING < 20, true);
console.log(`${checks} checks passed`);
