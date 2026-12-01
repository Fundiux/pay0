// Client links stored by the IQ imports (no alias, no associate) must still say their IQ catalog and associate.
const assert = require("node:assert");
const path = require("node:path");
const { catalogsForClient, completeClientIqLinks, partnerIdsByName } = require(path.resolve(__dirname, "../../functions/lib/modules/beneficiaries/iqLinkDomain"));
const profiles = new Map([["p-rr", { alias: "RR", associatedName: "RR" }], ["p-pay0", { alias: "PAY0", associatedName: "ELIUT" }]]);
const partners = partnerIdsByName([{ iqLink: { partnerName: "RR", partnerId: 95 } }, { iqLinksByProfile: { x: { partnerName: "eliut", partnerId: "245" } } }]);
const bare = { iqLinksByProfile: { "p-rr": { status: "LINKED", active: true, clientId: "10", profileId: "p-rr" } } };
assert.deepStrictEqual(catalogsForClient(bare), []);
const [rr] = catalogsForClient(completeClientIqLinks(bare, profiles, partners));
assert.deepStrictEqual([rr.catalog, rr.partnerName, rr.partnerId, rr.clientIqId], ["iq-group-rr", "RR", "95", "10"]);
const [eliut] = catalogsForClient(completeClientIqLinks({ iqLinksByProfile: { "p-pay0": { status: "LINKED", clientId: "11", partnerName: "ELIUT" } } }, profiles, partners));
assert.deepStrictEqual([eliut.catalog, eliut.partnerId], ["iq-group-pay0", "245"]);
// What a link already says wins, and an unknown profile or an unlinked client gives nothing.
const [own] = catalogsForClient(completeClientIqLinks({ iqLinksByProfile: { "p-rr": { status: "LINKED", clientId: "1", profileAlias: "BETELL 1", partnerName: "RR", partnerId: "7" } } }, profiles, partners));
assert.deepStrictEqual([own.profileAlias, own.partnerId], ["BETELL 1", "7"]);
assert.deepStrictEqual(catalogsForClient(completeClientIqLinks({ iqLinksByProfile: { other: { status: "LINKED", clientId: "1" } } }, profiles, partners)), []);
assert.deepStrictEqual(catalogsForClient(completeClientIqLinks({ iqLinksByProfile: { "p-rr": { status: "PENDING", clientId: "1" } } }, profiles, partners)), []);
assert.strictEqual(partnerIdsByName([{ iqLink: { partnerName: "A", partnerId: 1 } }, { iqLink: { partnerName: "A", partnerId: 2 } }]).size, 0);
console.log("PASS iq client links without alias");
