const assert = require("node:assert/strict");

const projectId = process.env.GCLOUD_PROJECT || "";
if (!projectId.startsWith("demo-") || !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "")) {
  throw new Error("This regression test requires an isolated Firestore emulator.");
}

const admin = require("../../functions/node_modules/firebase-admin");
admin.initializeApp({ projectId });
const db = admin.firestore();
const { setClientOperationCost, setUserOperationCost } = require("../../functions/lib/modules/rates/callables");
const { equivalentRate, minimumRateForBase } = require("../../functions/lib/modules/rates/percentBase");

async function run() {
  const rootId = "rate-fixture-" + Date.now();
  const clientId = rootId + "-client";
  const userId = rootId + "-operator";
  const despachoId = rootId + "-dispatch";
  const operationTypeKey = "TRANSFERENCIA";
  const common = { despachoId, operationTypeKey };
  const base = db.doc(`despachos/${despachoId}/costos/${operationTypeKey}`);
  await Promise.all([
    db.doc(`users/${rootId}`).set({ rootId, role: "superadmin", isActive: true }),
    db.doc(`users/${userId}`).set({ rootId, parentUserId: rootId, role: "operador", isActive: true }),
    db.doc(`clients/${clientId}`).set({ rootId, managedByUserId: userId }),
    base.set({ baseCost: 3, calculationBaseType: "TOTAL", pricingMode: "PERCENT" }),
  ]);

  const call = (fn, data, uid = rootId) => fn.run({ auth: { uid, token: {} }, data: { ...common, ...data } });
  const forbiddenPrice = minimum => ({ code: "failed-precondition", message: new RegExp(minimum) });

  assert.equal(equivalentRate(3, "PERCENT", "TOTAL", "SUBTOTAL"), 3.48);
  assert.equal(minimumRateForBase(3.5, "PERCENT", "SUBTOTAL", "TOTAL"), 3.0173);
  assert.equal(minimumRateForBase(3.6, "PERCENT", "TOTAL", "SUBTOTAL"), 4.176);
  assert.equal(minimumRateForBase(300, "FIXED", "TOTAL", "SUBTOTAL"), 300);

  await assert.rejects(call(setUserOperationCost, { userId, assignedCost: 3.47, calculationBaseType: "SUBTOTAL" }), forbiddenPrice("3.48%"));
  await call(setUserOperationCost, { userId, assignedCost: 3, calculationBaseType: "TOTAL" });
  await assert.rejects(call(setClientOperationCost, { clientId, assignedCost: 3.4799, calculationBaseType: "SUBTOTAL" }), forbiddenPrice("3.48%"));
  await call(setClientOperationCost, { clientId, assignedCost: 3.48, calculationBaseType: "SUBTOTAL" });
  await call(setClientOperationCost, { clientId, assignedCost: 3.5, calculationBaseType: "SUBTOTAL" });
  await assert.rejects(call(setClientOperationCost, { clientId, assignedCost: 4, calculationBaseType: "TOTAL" }, userId), { code: "permission-denied" });

  await call(setUserOperationCost, { userId, assignedCost: 3.5, calculationBaseType: "SUBTOTAL" });
  await assert.rejects(call(setClientOperationCost, { clientId, assignedCost: 3.0172, calculationBaseType: "TOTAL" }), forbiddenPrice("3.0173%"));
  await call(setClientOperationCost, { clientId, assignedCost: 3.0173, calculationBaseType: "TOTAL" });
  await call(setClientOperationCost, { clientId, assignedCost: 3.5, calculationBaseType: "SUBTOTAL" });
  console.log("PASS rate base equivalence in both directions, pricing precision, and operator permissions");
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => admin.app().delete());
