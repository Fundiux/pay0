// Pure checks (no emulator, no network): an application made in PAY0 on a pago brought from IQ.
const assert = require("node:assert/strict");
const fs = require("node:fs");
global.fetch = async () => { throw new Error("EXTERNAL_NETWORK_FORBIDDEN"); };
const { selectIqOriginProfileReference } = require("../../functions/lib/modules/iq/originIdentity.js");
const { buildPagoCoverageApplyPatch, getPagoCoverageState } = require("../../functions/lib/modules/deposits/foundation.js");

let checks = 0;
const eq = (a, b, label) => { assert.deepEqual(a, b, label); checks++; };
const throws = (fn, label) => { assert.throws(fn, /IDENTITY_ORIGIN_UNRESOLVED/, label); checks++; };

// 1. Origin profile of an IQ-imported pago ------------------------------------------------------------------
const imported = { source: "IQ_IMPORT", canonicalIqProfileId: "profRR" };
eq(selectIqOriginProfileReference(imported), { profileId: "profRR", reason: "IQ_IMPORT_CANONICAL_PROFILE" }, "pago de IQ usa su perfil canonico");
eq(selectIqOriginProfileReference({ ...imported, originIqProfileId: "profOrigen" }), { profileId: "profOrigen", reason: "PERSISTED_ORIGIN" }, "el origen guardado manda");
throws(() => selectIqOriginProfileReference({ canonicalIqProfileId: "profRR" }), "un movimiento que no viene de IQ no usa el perfil canonico");
throws(() => selectIqOriginProfileReference({ ...imported, iqExecutionProfileId: "otro" }), "evidencia que discrepa sigue siendo ambigua");
eq(selectIqOriginProfileReference({ ...imported, iqExecutionProfileId: "profRR" }).profileId, "profRR", "evidencia que coincide no es ambigua");

// 2. Coverage fields stay in step -------------------------------------------------------------------------------
const pago = { source: "IQ_IMPORT", montoTotal: 135000, totalAplicado: 0, saldoDisponible: 135000 };
eq(buildPagoCoverageApplyPatch(pago, 135000), {
  montoAplicado: 135000, montoDisponible: 0, montoAplicadoSolicitudes: 135000, montoDisponibleSolicitudes: 0,
  totalAplicado: 135000, saldoDisponible: 0,
}, "aplicar todo deja totalAplicado y saldoDisponible al dia");
const partial = buildPagoCoverageApplyPatch({ montoTotal: 100000, totalAplicado: 40000, saldoDisponible: 60000 }, 10000);
eq([partial.totalAplicado, partial.saldoDisponible, partial.montoAplicadoSolicitudes], [50000, 50000, 50000], "parcial parte de lo ya aplicado en IQ");
eq(getPagoCoverageState({ montoTotal: 100000, totalAplicado: 40000, saldoDisponible: 60000 }), { total: 100000, applied: 40000, available: 60000 }, "lee los campos de IQ");
eq(Object.keys(buildPagoCoverageApplyPatch({ montoTotal: 500 }, 100)).sort(), ["montoAplicado", "montoAplicadoSolicitudes", "montoDisponible", "montoDisponibleSolicitudes"], "un pago de PAY0 no gana campos de IQ");

// 3. Once IQ has the application the daily sync recognises it -------------------------------------------------------
const planner = fs.readFileSync("functions/src/modules/iqHistoricalImport/planner.ts", "utf8");
assert.ok(planner.includes('return ["iqApplicationId", "externalIqId", "originalIqEntityId"];'), "el planner busca la aplicacion por iqApplicationId");
assert.ok(planner.includes('matches.length?"NO_OP"'), "con enlace fuerte existente la aplicacion es NO_OP"); checks += 2;
const callables = fs.readFileSync("functions/src/modules/paymentApplications/callables.ts", "utf8");
assert.ok(/iqApplicationId:\s*cleanDispatchText\(plan\.iqApplicationId\)/.test(callables), "el envio a IQ guarda iqApplicationId en la aplicacion"); checks++;

console.log(`ok ${checks} checks`);
