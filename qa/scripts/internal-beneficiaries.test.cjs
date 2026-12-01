// A user's own accounts: same method id as Beneficiarios, enabled in the user's clients, receipts never sent.
const assert = require("node:assert");
const path = require("node:path");
const { createHash } = require("node:crypto");
const lib = (file) => require(path.resolve(__dirname, "../../functions/lib/modules", file));
const { clientBelongsToUser, internalMethodId, internalMethodTipo } = lib("commissionDistributions/internalBeneficiaryDomain");
const { isDispersionReceiptBlocked } = lib("documentDelivery/whatsappDeliveryDomain");
const { normalizePersonalCommissionAccount } = lib("commissionDistributions/personalAccounts");

assert.ok(clientBelongsToUser({ adminId: "u" }, "u", "superadmin"));
assert.ok(clientBelongsToUser({ adminId: "a", operadorId: "u" }, "u", "operador"));
assert.ok(clientBelongsToUser({ adminId: "a", managedByUserId: "u" }, "u", "operador"));
assert.ok(clientBelongsToUser({ createdBy: "u" }, "u", "admin"));
// A superadmin who captured another user's client does not receive it.
assert.ok(!clientBelongsToUser({ adminId: "a", managedByUserId: "u", createdBy: "u" }, "u", "superadmin"));
assert.ok(!clientBelongsToUser({}, "", "admin"));

const clabe = "030580900049084062";
assert.strictEqual(internalMethodId("c1", "CLABE", clabe), "cbm_" + createHash("sha1").update(`c1|CLABE|${clabe}`).digest("hex"));
assert.strictEqual(internalMethodTipo({ instrumentType: "CARD" }), "TDC");
assert.strictEqual(internalMethodTipo({ instrumentType: "CARD", methodTipo: "DEBITO" }), "DEBITO");

const dispersion = { adminId: "a" }, client = { adminId: "a" };
assert.strictEqual(isDispersionReceiptBlocked(dispersion, client, { internalAccount: true }), true);
assert.strictEqual(isDispersionReceiptBlocked(dispersion, client, { sourceType: "PERSONAL_COMMISSION" }), true);
assert.strictEqual(isDispersionReceiptBlocked(dispersion, client, {}), false);
assert.strictEqual(isDispersionReceiptBlocked(dispersion, client), false);

const base = { ownerUid: "u", rootId: "r", bankName: "AMERICAN EXPRESS", bankCode: "103", beneficiaryName: "EUNICE CALDERON", instrumentType: "CARD" };
assert.strictEqual(normalizePersonalCommissionAccount({ ...base, instrumentNumber: "3".repeat(15) }).instrumentNumber.length, 15);
assert.throws(() => normalizePersonalCommissionAccount({ ...base, bankCode: "012", instrumentNumber: "3".repeat(15) }));
console.log("PASS internal beneficiaries");
