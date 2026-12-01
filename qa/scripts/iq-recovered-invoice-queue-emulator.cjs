// Emulator check of the pass that queues the invoices of solicitudes recovered from IQ. Run after the Functions build, with
// the Firestore emulator: no IQ or network access.
const assert = require("node:assert/strict");
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "") || !String(process.env.GCLOUD_PROJECT || "").startsWith("demo-")) throw new Error("DEMO_LOOPBACK_REQUIRED");
const admin = require("../../functions/node_modules/firebase-admin");
admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = admin.firestore();
const { queueRecoveredInvoices } = require("../../functions/lib/modules/iq/solicitudInvoiceImportCallables.js");

const root = `q-${Date.now()}`;
let checks = 0;
const eq = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };
const seed = (id, group, extra = {}) => db.doc(`solicitudes/${root}-${id}`).set({
  rootId: root, source: "IQ_IMPORT", importMode: "DAILY_SYNC", importVersion: 7, importRunId: `p4d_${root}`, originalIqEntityId: id, iqId: id,
  canonicalIqGroupId: group, canonicalIqProfileId: group === "iq-group-rr" ? "profile-rr" : "profile-eliut", invoiceStatus: "INVOICED", status: "PROCESANDO", folio: `SIQP${id}`, monto: 100,
  createdAt: admin.firestore.Timestamp.fromDate(new Date("2025-08-01T12:00:00Z")), ...extra,
});
const jobs = async () => (await db.collection("iqInvoiceJobs").where("rootId", "==", root).get()).docs.map((doc) => doc.data());

(async () => {
  for (let i = 0; i < 8; i++) await seed(`1${i}`, "iq-group-pay0");
  for (let i = 0; i < 3; i++) await seed(`2${i}`, "iq-group-rr");
  await seed("30", "iq-group-rr", { iqInvoiceImportStatus: "IMPORTED" });
  await seed("31", "iq-group-rr", { invoiceStatus: "NOT_INVOICED" });
  await seed("32", "iq-group-rr", { status: "CANCELADA" });
  await seed("33", "iq-group-rr", { canonicalIqProfileId: "" });
  await seed("34", "iq-group-rr");
  await db.doc(`iqInvoiceJobs/invoice_${root}-34`).set({ rootId: root, status: "REVIEW_NO_INVOICE", solicitudId: `${root}-34`, nextRunAt: null });

  const first = await queueRecoveredInvoices(6);
  eq([first.pending, first.queued, first.withoutIqData], [11, 6, 0], "a row without its IQ profile is not a recovered record");
  const queued = (await jobs()).filter((job) => job.status === "QUEUED");
  eq([queued.filter((job) => job.profileId === "profile-rr").length, queued.filter((job) => job.profileId === "profile-eliut").length], [3, 3], "shared between IQ users");
  eq(queued.every((job) => job.marker === `IQ_IMPORT:${job.iqFolio}`), true);
  const second = await queueRecoveredInvoices(100);
  eq([second.pending, second.queued], [5, 5]);
  eq((await queueRecoveredInvoices(100)).queued, 0, "a job is never queued twice");
  eq((await db.doc(`iqInvoiceJobs/invoice_${root}-34`).get()).get("status"), "REVIEW_NO_INVOICE", "one in review stays there");
  eq((await jobs()).length, 12);
  console.log(`iq-recovered-invoice-queue-emulator: ${checks} checks passed`);
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
