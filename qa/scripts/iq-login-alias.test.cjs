// Pure checks of the IQ login names PAY0 recognises. Run after the Functions build.
const assert = require("node:assert/strict");
const path = require("node:path");
const { resolveIqPay0Identity } = require(path.resolve(__dirname, "../../functions/lib/modules/iq/iqPay0Identity.js"));

const RR = { canonicalIqGroupId: "iq-group-rr", canonicalIqProfileId: "Q3TaFdNTdR2mLPh7KcTi" };
const ELIUT = { canonicalIqGroupId: "iq-group-pay0", canonicalIqProfileId: "bEGPMuplqNHMZ3lvYkeb" };

const ejct = resolveIqPay0Identity({ ...RR, iqUsername: "ejct" });
assert.equal(ejct?.iqUsername, "RR"); assert.equal(ejct?.pay0UserLabel, "BETELL");
assert.equal(resolveIqPay0Identity({ ...RR, iqUsername: "RR" })?.pay0UserLabel, "BETELL");
assert.equal(resolveIqPay0Identity({ ...ELIUT, iqUsername: "EJCT" }), null, "EJCT only counts inside the RR group");
assert.equal(resolveIqPay0Identity({ iqUsername: "EJCT" }), null, "EJCT without a group proves nothing");
assert.equal(resolveIqPay0Identity({ ...RR, iqUsername: "OPER BETELL 1" }), null, "other logins stay unmapped");
console.log("6 checks passed");
