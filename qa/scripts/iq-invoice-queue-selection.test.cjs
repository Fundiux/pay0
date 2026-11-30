// Pure checks of which queued IQ invoice downloads run. Run after the Functions build.
const assert = require("node:assert/strict");
const path = require("node:path");
const { selectDueInvoiceJobs } = require(path.resolve(__dirname, "../../functions/lib/modules/iq/invoiceQueueSelection.js"));

const now = 1_000_000;
const limits = { own: 30, recovered: 10 };
const job = (id, recovered, nextRunAtMs, inWindow = true) => ({ id, recovered, nextRunAtMs, inWindow });

// 200 recovered jobs sort before PAY0's own by id: the own one still runs.
const backlog = Array.from({ length: 200 }, (_, i) => job(`invoice_a${String(i).padStart(3, "0")}`, true, now - 10));
const picked = selectDueInvoiceJobs([...backlog, job("invoice_zz-own", false, now - 5)], now, limits);
assert.ok(picked.some((row) => row.id === "invoice_zz-own"), "a job at the end of the queue is reached");
assert.equal(picked.filter((row) => row.recovered).length, 10);

// A job just retried (rescheduled to a recent time) goes behind the ones that have waited longer.
const fair = selectDueInvoiceJobs([...Array.from({ length: 10 }, (_, i) => job(`invoice_a${i}`, true, now - 1)), job("invoice_z-waiting", true, now - 500)], now, limits);
assert.equal(fair[0].id, "invoice_z-waiting");

assert.deepEqual(selectDueInvoiceJobs([job("later", true, now + 1)], now, limits), [], "not due yet");
assert.deepEqual(selectDueInvoiceJobs([job("own-closed", false, now - 1, false)], now, limits), [], "own work waits for the window");
assert.equal(selectDueInvoiceJobs([job("rec-closed", true, now - 1, false)], now, limits).length, 1, "recovered work does not wait");
console.log("6 checks passed");
