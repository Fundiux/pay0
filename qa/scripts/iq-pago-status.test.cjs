// The IQ state of an imported pago is kept as IQ shows it. Run after the Functions build.
const assert = require("node:assert/strict");
const path = require("node:path");
const { iqDepositStatusFields, syncImportedPagoIqStatus } = require(path.resolve(__dirname, "../../functions/lib/modules/iqDailySync/pagoIqStatus.js"));
assert.deepEqual(iqDepositStatusFields({ conciliation_status: "Conciliado", operation_status: "En Operacion" }), { iqDepositReconciliationStatus: "Conciliado", iqDepositOperationStatus: "En Operacion" });
assert.deepEqual(iqDepositStatusFields({ conciliation_status: "Sin Conciliar" }), { iqDepositReconciliationStatus: "Sin Conciliar", iqDepositOperationStatus: "" });
assert.equal(iqDepositStatusFields({}), null);
const docs = [
  { id: "a", data: { source: "IQ_IMPORT", importMode: "DAILY_SYNC", importRunId: "p4d_12345678", importVersion: 7, canonicalIqProfileId: "P", originalIqEntityId: "1" } },
  { id: "b", data: { source: "IQ_IMPORT", importMode: "DAILY_SYNC", importRunId: "p4d_12345678", importVersion: 7, canonicalIqProfileId: "P", originalIqEntityId: "2", iqDepositReconciliationStatus: "Conciliado", iqDepositOperationStatus: "" } },
  { id: "c", data: { source: "IQ_IMPORT", importMode: "DAILY_SYNC", importRunId: "p4d_12345678", importVersion: 7, canonicalIqProfileId: "OTHER", originalIqEntityId: "1" } },
  { id: "d", data: { source: "IQ_IMPORT", importMode: "DAILY_SYNC", importRunId: "p4d_12345678", importVersion: 7, canonicalIqProfileId: "P", originalIqEntityId: "9" } },
].map((row) => ({ id: row.id, data: () => row.data, ref: { update: async (patch) => { updates[row.id] = patch; } } }));
const updates = {};
const db = { collection: () => ({ where() { return this; }, limit() { return this; }, get: async () => ({ docs }) }) };
const deposits = new Map([["1", { conciliation_status: "Conciliado" }], ["2", { conciliation_status: "Conciliado" }]]);
(async () => {
  const n = await syncImportedPagoIqStatus(db, "root", "P", deposits);
  assert.equal(n, 1); assert.deepEqual(Object.keys(updates), ["a"]); assert.equal(updates.a.iqDepositReconciliationStatus, "Conciliado");
  console.log("8 checks passed");
})();
