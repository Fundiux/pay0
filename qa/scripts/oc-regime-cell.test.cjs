const test = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const { parseOcFiscalMetadataBuffer } = require("../../functions/lib/modules/solicitudDocuments/service.js");

async function workbook(regime) {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet("OC");
  sheet.getRow(1).values = ["Moneda", "USD"];
  sheet.getRow(2).values = ["REGIMEN FISCAL:", regime];
  sheet.getRow(3).values = ["Cantidad", "Clave Unidad", "Clave Concepto", "Concepto", "Precio unitario", "Importe"];
  sheet.getRow(4).values = [1, "H87", "31162800", "Pieza de prueba", 210.7413, 210.74];
  return Buffer.from(await book.xlsx.writeBuffer());
}

test("an empty regime cell does not take digits from a price", async () => {
  assert.equal((await parseOcFiscalMetadataBuffer(await workbook(""))).fiscalRegime, "");
});

test("the labelled regime cell is still read", async () => {
  const result = await parseOcFiscalMetadataBuffer(await workbook("626 - Simplificado de Confianza"));
  assert.equal(result.fiscalRegime, "626");
  assert.equal(result.currency, "USD");
});
