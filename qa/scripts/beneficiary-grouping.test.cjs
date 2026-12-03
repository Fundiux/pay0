// One person in one client is one beneficiary: the plan that merges split cards and the pick used by new accounts.
const assert = require("node:assert/strict");
const { planBeneficiaryMerge, pickTargetBeneficiary, beneficiaryNameKey } = require("../../functions/lib/modules/beneficiaries/beneficiaryGrouping.js");
const ben = (id, nombre, extra = {}) => ({ id, clientId: "c1", nombre, active: true, ...extra });
const clabe = n => `0121800000000000${String(n).padStart(2, "0")}`;
const method = (id, beneficiaryId, number, extra = {}) => ({ id, beneficiaryId, clabe: clabe(number), last4: clabe(number).slice(-4), bankName: "BBVA", active: true, ...extra });

assert.equal(beneficiaryNameKey("  Eunice   Calderón "), beneficiaryNameKey("EUNICE CALDERON"), "same normalization as IQ names");
assert.equal(pickTargetBeneficiary([ben("b", "X", { number: 5 }), ben("a", "X", { number: 2 }), ben("c", "X", { number: 2, createdMs: 1 })]).id, "c", "lowest folio, then earliest");
// Several cards of one person join the oldest; other people and other clients stay alone.
const plan = planBeneficiaryMerge(
  [ben("b1", "ELIUT BARRERA SOSA", { number: 1 }), ben("b2", "Eliut Barrera Sosa", { number: 7 }), ben("b3", "ELIUT BARRERA SOSA", { number: 9 }), ben("o", "OTRA PERSONA", { number: 2 }),
    { ...ben("x", "ELIUT BARRERA SOSA", { number: 3 }), clientId: "c2" }, ben("off", "ELIUT BARRERA SOSA", { number: 4, active: false })],
  [method("m1", "b1", 1), method("m2", "b2", 2), method("m3", "b3", 3), method("m4", "b3", 4, { active: false }), method("mo", "o", 5)]);
assert.equal(plan.length, 1);
assert.deepEqual([plan[0].target, plan[0].switchOff.sort(), plan[0].moves.map(m => m.methodId).sort(), plan[0].review], ["b1", ["b2", "b3"], ["m2", "m3"], null]);
// Different RFC or CURP are not joined; a repeated account is not joined either.
assert.equal(planBeneficiaryMerge([ben("a", "N", { rfc: "AAA010101AAA" }), ben("b", "N", { rfc: "BBB010101BBB" })], [])[0].review, "RFC_O_CURP_DISTINTOS");
assert.equal(planBeneficiaryMerge([ben("a", "N"), ben("b", "N", { curp: "X" }), ben("c", "N", { curp: "Y" })], [])[0].review, "RFC_O_CURP_DISTINTOS");
assert.equal(planBeneficiaryMerge([ben("a", "N", { number: 1 }), ben("b", "N", { number: 2 })], [method("m1", "a", 1), method("m2", "b", 1)])[0].review, "CUENTA_DUPLICADA");
assert.deepEqual(planBeneficiaryMerge([ben("a", "N"), ben("b", "M")], []), []);
assert.deepEqual(planBeneficiaryMerge([ben("a", "N", { number: 1 }), ben("b", "N", { number: 2 })], [])[0].moves, [], "an empty duplicate is only switched off");
console.log("PASS beneficiary grouping");
