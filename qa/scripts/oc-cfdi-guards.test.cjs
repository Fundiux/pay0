const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { findSatFiscalRegime, cfdiCurrencyHoldReason } = require(path.resolve(__dirname, "../../functions/lib/modules/facturama/satReceiverRules.js"));

test("regime: catalog codes only, never a price", () => {
  assert.equal(findSatFiscalRegime("210.7413"), "");
  assert.equal(findSatFiscalRegime("2,729.97 $ 601.50 626,000"), "");
  assert.equal(findSatFiscalRegime("210"), "");
  assert.equal(findSatFiscalRegime("601 - General de Ley Personas Morales"), "601");
  assert.equal(findSatFiscalRegime("Régimen 626."), "626");
});

test("currency: foreign or ambiguous OC holds the CFDI", () => {
  assert.equal(cfdiCurrencyHoldReason({ currency: "MXN" }), "");
  assert.equal(cfdiCurrencyHoldReason({}), "");
  assert.match(cfdiCurrencyHoldReason({ currency: "USD" }), /MXN/);
  assert.match(cfdiCurrencyHoldReason({ currency: "MXN", ocRecognition: { issues: ["CURRENCY_AMBIGUOUS"] } }), /más de una moneda/);
  assert.match(cfdiCurrencyHoldReason({ ocRecognition: { issues: ["FOREIGN_CURRENCY"] } }), /MXN/);
});
