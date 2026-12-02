const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

require.extensions[".ts"] = (module, filename) => {
  module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
};

const { matchOcSatLine, selectOcSatFallback, ocSatSelectionFromMethod, mostGeneralOcSatPair } = require("../../functions/src/modules/facturama/ocSatClassification.ts");
const { ocNeedsIqReview, requiresOcIqReview } = require("../../functions/src/modules/solicitudDocuments/ocIqReview.ts");

const entry = (productCode, commercialDescription, type, extra = {}) => ({
  productCode, satDescription: commercialDescription, type, unitCode: type === "SERVICIO" ? "E48" : "H87",
  unit: type === "SERVICIO" ? "Unidad de servicio" : "Pieza", commercialDescription, family: "", csfSupport: "",
  corporatePurposeSupport: "", retentionRequired: "NO", status: "AUTORIZADO", notes: "", ...extra,
});
const catalog = [
  entry("72141702", "Renta de barreras anti derrame", "SERVICIO"),
  entry("72140000", "Servicios de construccion generales", "SERVICIO"),
  entry("31161500", "Tornillos y pernos", "PRODUCTO"),
  entry("31160000", "Tornilleria y herrajes en general", "PRODUCTO"),
];
const pick = (description, unit = "E48", entries = catalog) => {
  const matched = matchOcSatLine({ productCode: "", unit, description }, entries);
  if (matched.entry) return { selection: ocSatSelectionFromMethod(matched.method), productCode: matched.entry.productCode };
  const fallback = selectOcSatFallback({ productCode: "", unit, description }, entries);
  return fallback && { selection: fallback.selection, productCode: fallback.entry.productCode };
};

// Coincidencia exacta con la descripción del catálogo.
assert.deepEqual(pick("Renta de barreras anti derrame"), { selection: "EXACTA", productCode: "72141702" });
// Coincidencia parcial: gana la clave del catálogo que mejor coincide.
assert.deepEqual(pick("Renta de barreras para derrame en planta"), { selection: "MEJOR_COINCIDENCIA", productCode: "72141702" });
// Sin coincidencia: la clave más general del tipo (servicio por la unidad E48).
assert.deepEqual(pick("Asesoria especial de logistica", "E48"), { selection: "GENERAL_FALLBACK", productCode: "72140000" });
// Sin coincidencia y unidad de pieza: la general de productos.
assert.deepEqual(pick("Articulo sin descripcion conocida", "H87"), { selection: "GENERAL_FALLBACK", productCode: "31160000" });
// Una clave marcada como general para OC tiene prioridad sobre la heurística.
const flagged = [...catalog, entry("80141600", "Servicios profesionales", "SERVICIO", { ocGeneralFallback: true })];
assert.deepEqual(pick("Asesoria especial de logistica", "E48", flagged), { selection: "GENERAL_FALLBACK", productCode: "80141600" });
// Un catálogo sin ninguna clave general identificable no inventa una: se informa, no se bloquea.
assert.equal(pick("Asesoria especial", "E48", [entry("72141702", "Renta de barreras", "SERVICIO")]), undefined);
// Una clave no autorizada nunca se elige.
assert.equal(pick("Renta de barreras anti derrame", "E48", [entry("72141702", "Renta de barreras anti derrame", "SERVICIO", { status: "REVISIÓN" })]), undefined);
// Para una factura con claves distintas se usa la más general.
assert.equal(mostGeneralOcSatPair([{ productCode: "72141702", unitCode: "E48" }, { productCode: "72140000", unitCode: "E48" }]).productCode, "72140000");
console.log("PASS clasificación SAT: exacta, mejor coincidencia y general");

// IQ solo se frena si la OC no se pudo leer o el emisor no coincide.
assert.equal(ocNeedsIqReview({ sameIssuer: true, hasCommercialMetadata: true, recognitionStatus: "ACCEPTED" }), false);
assert.equal(ocNeedsIqReview({ sameIssuer: true, hasCommercialMetadata: true }), false);
assert.equal(ocNeedsIqReview({ sameIssuer: true, hasCommercialMetadata: false }), true, "OC ilegible");
assert.equal(ocNeedsIqReview({ sameIssuer: true, hasCommercialMetadata: true, recognitionStatus: "REVIEW_REQUIRED" }), true);
assert.equal(ocNeedsIqReview({ sameIssuer: false, hasCommercialMetadata: true, recognitionStatus: "ACCEPTED" }), true, "emisor distinto");
// La clasificación SAT, aunque quede por revisar, no frena IQ.
assert.equal(requiresOcIqReview({ ocSatClassification: { uploadId: "u1", status: "REVIEW_REQUIRED" } }), false);
assert.equal(requiresOcIqReview({ ocRecognition: { uploadId: "u1", status: "UNREADABLE" } }), true);
assert.equal(requiresOcIqReview({ ocIqReview: { uploadId: "u1", status: "REVIEW_REQUIRED" } }), true);
assert.equal(requiresOcIqReview({ ocIqReview: { uploadId: "u1", status: "REVIEW_REQUIRED" } }, "otra"), false);
console.log("PASS freno de IQ solo por OC ilegible o emisor distinto");
