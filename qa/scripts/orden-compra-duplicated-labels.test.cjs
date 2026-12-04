const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");

require.extensions[".ts"] = (module, filename) => {
  const source = fs.readFileSync(filename, "utf8");
  module._compile(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
};

const { resolveOrdenCompraTotalsFromFile } = require("../../src/lib/ordenCompraTotalResolver.ts");
const { parseOrdenCompraWorkbookFile } = require("../../src/lib/ordenCompraParser.ts");
const { applyOcUploadClassification, prepareOrdenCompraAttachment, prepareOrdenCompraAttachments, prepareOrdenCompraForUpload } = require("../../src/lib/prepareOrdenCompraAttachment.ts");

const uploadLimit = 1024 * 1024;

async function oversizedWorkbook(workbook) {
  const archive = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
  // Exercise the upload size boundary without thousands of generated catalog rows.
  archive.file("xl/test-catalog-padding.bin", Buffer.alloc(uploadLimit));
  return new File([await archive.generateAsync({ type: "nodebuffer", compression: "STORE" })], "orden-iq.xlsx");
}

async function main() {
  for (const [name, subtotal, iva, expected] of [
    ["orden-con-etiquetas-duplicadas", 53701.82, 8592.29, 62294.11],
    ["orden-con-iva-unico", 100, 16, 116],
  ]) {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("OC");
    for (const [row, label, amount] of [[2, "Subtotal:", subtotal], [3, "IVA:", iva], [4, "TOTAL:", expected]]) {
      sheet.getCell(`J${row}`).value = label;
      sheet.getCell(`K${row}`).value = label;
      sheet.getCell(`L${row}`).value = amount;
    }
    if (name === "orden-con-iva-unico") sheet.getCell("J3").value = null;
    const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
    const results = await resolveOrdenCompraTotalsFromFile({
      name: `${name}.xlsx`,
      size: bytes.length,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    });
    const result = results.get("OC");
    assert.equal(result?.ok, true, `${name}: ${result?.error}`);
    assert.equal(result.arithmeticValid, true, name);
    assert.equal(result.total, expected, name);
    console.log(`PASS ${name}: ${result.total}`);
  }

  { // bloque de la plantilla anterior (main), aislado para no chocar con el bloque de la copia ligera
  const municipal = new ExcelJS.Workbook();
  const municipalOrder = municipal.addWorksheet("Orden de Compra");
  for (const [address, value] of Object.entries({
    A1: "Orden de Compra", A3: "PROVEEDOR:", C3: "Proveedor QA",
    A7: "Razón Social:", C7: "Municipio QA", A8: "RFC:", C8: "ABC850101A49",
    A9: "Régimen Fiscal:", C9: "Régimen QA", A16: "Método de Pago:", C16: "PPD",
    A17: "Moneda", C17: "MXN", A18: "Forma de Pago", C18: "99", A19: "Uso de CFDI:", C19: "G03",
    E23: "Subtotal:", F23: 100, E24: "IVA:", F24: 16, E25: "Total:", F25: 116,
  })) municipalOrder.getCell(address).value = value;
  for (const range of ["A3:B4", "C8:D8", "C9:D9", "C17:D17"]) municipalOrder.mergeCells(range);
  municipalOrder.getRow(21).values = ["Cantidad", "Clave Unidad", "Clave Concepto", "Concepto", "Precio Unitario", "Importe"];
  municipalOrder.getRow(22).values = [1, "E48", "72101500", "Mantenimiento", 100, 100];
  const municipalFile = new File([await municipal.xlsx.writeBuffer()], "municipal.xlsx");
  const [municipalParsed] = await parseOrdenCompraWorkbookFile(await prepareOrdenCompraAttachment(municipalFile, uploadLimit));
  assert.equal(municipalParsed.ok, true, municipalParsed.warnings.join(", "));
  assert.equal(municipalParsed.clienteNombre, "Municipio QA");
  assert.equal(municipalParsed.rfc, "ABC850101A49");
  assert.equal(municipalParsed.proveedorNombre, "Proveedor QA");
  assert.equal(municipalParsed.tipoFactura, "PPD");
  assert.equal(municipalParsed.moneda, "MXN");
  assert.equal(municipalParsed.conceptoPrincipal, "Mantenimiento");
  assert.equal(municipalParsed.total, 116);
  console.log("PASS orden municipal con celdas combinadas");
  }

  const workbook = new ExcelJS.Workbook();
  const order = workbook.addWorksheet("Orden de Compra");
  const cells = {
    A1: "ORDEN DE COMPRA",
    A3: "P R O V E E D O R :",
    A6: "C L I E N T E :",
    C4: "Proveedor de prueba",
    C7: "Cliente de prueba",
    K7: "XAXX010101000",
    M9: "Método de Pago",
    N8: "G03 - Gastos en general",
    N9: "PPD - Pago en parcialidades o diferido",
    N10: "99 - Por definir",
    A7: "Razón Social",
    H12: "Concepto",
    N12: "Cantidad",
    P12: "Precio Unitario",
    Q12: "Importe",
    H13: "Servicio de prueba",
    N13: 2,
    P13: 41,
    Q13: 82,
    H14: "Segunda partida de prueba",
    N14: 1,
    P14: 18,
    Q14: 18,
    N27: "MXN",
    O26: "Subtotal",
    Q26: 100,
    O27: "IVA",
    Q27: 16,
    O28: "Total",
    Q28: { formula: "Q26+Q27", result: 116 },
  };
  for (const [address, value] of Object.entries(cells)) order.getCell(address).value = value;
  order.mergeCells("O28:P28");
  const catalog = workbook.addWorksheet("CP", { state: "veryHidden" });
  catalog.getCell("A50001").value = "Catálogo";

  const bytes = await workbook.xlsx.writeBuffer();
  const [parsed, extraSheet] = await parseOrdenCompraWorkbookFile(new File([bytes], "orden-iq.xlsx"));
  assert.equal(extraSheet, undefined);
  assert.equal(parsed?.ok, true, parsed?.warnings.join(", "));
  assert.equal(parsed.proveedorNombre, "Proveedor de prueba");
  assert.equal(parsed.clienteNombre, "Cliente de prueba");
  assert.equal(parsed.rfc, "XAXX010101000");
  assert.equal(parsed.tipoFactura, "PPD");
  assert.equal(parsed.moneda, "MXN");
  assert.equal(parsed.montoSolicitud, 116);

  catalog.state = "visible";
  const oversized = await workbook.xlsx.writeBuffer();
  await assert.rejects(
    parseOrdenCompraWorkbookFile(new File([oversized], "orden-iq-con-hoja-visible-grande.xlsx")),
    /50,000 filas/,
  );
  console.log("PASS plantilla IQ con catálogo oculto y límite para hojas visibles");

  catalog.state = "veryHidden";
  order.getCell("J9").value = { formula: "'CP'!A1", result: "Municipio de prueba" };
  order.getCell("C9").dataValidation = { type: "list", formulae: ["CP!$A$1:$A$10"] };
  order.getCell("N9").dataValidation = { type: "list", formulae: ['"PUE,PPD"'] };
  const source = await oversizedWorkbook(workbook);
  const attachment = await prepareOrdenCompraAttachment(source, uploadLimit);
  assert.notEqual(attachment, source);
  assert.equal(attachment.name, source.name);
  assert.ok(attachment.size < uploadLimit);
  assert.equal(await prepareOrdenCompraAttachment(attachment, uploadLimit), attachment);

  const compact = new ExcelJS.Workbook();
  await compact.xlsx.load(await attachment.arrayBuffer());
  assert.deepEqual(compact.worksheets.map(sheet => sheet.name), ["Orden de Compra"]);
  const compactSheet = compact.worksheets[0];
  assert.deepEqual(compactSheet.getCell("Q28").value, { formula: "Q26+Q27", result: 116 });
  assert.equal(compactSheet.getCell("J9").value, "Municipio de prueba");
  assert.equal(compactSheet.getCell("C9").dataValidation, undefined);
  assert.deepEqual(compactSheet.getCell("N9").dataValidation.formulae, ['"PUE,PPD"']);
  assert.equal(compactSheet.getCell("H14").value, "Segunda partida de prueba");
  assert.equal(compactSheet.getCell("Q14").result, 18);
  const [converted] = await parseOrdenCompraWorkbookFile(attachment);
  assert.deepEqual(converted, parsed);

  order.getCell("J9").value = { formula: "'CP'!A1" };
  await assert.rejects(prepareOrdenCompraAttachment(await oversizedWorkbook(workbook), uploadLimit), /J9.*resultado guardado/);
  order.getCell("J9").value = null;
  workbook.addWorksheet("Anexo");
  await assert.rejects(prepareOrdenCompraAttachment(await oversizedWorkbook(workbook), uploadLimit), /varias hojas visibles/);
  workbook.removeWorksheet(workbook.getWorksheet("Anexo").id);
  workbook.addWorksheet("Anexo oculto", { state: "hidden" });
  await assert.rejects(prepareOrdenCompraAttachment(await oversizedWorkbook(workbook), uploadLimit), /hojas ocultas adicionales/);
  const smallIq = new File([bytes], "orden-iq-pequena.xlsx");
  assert.notEqual(await prepareOrdenCompraAttachment(smallIq, uploadLimit), smallIq);

  const batch = new ExcelJS.Workbook();
  const addAlternative = (name, header, items, total) => batch.addWorksheet(name).addRows([
    ["PO Number", "QA-100"], ["Proveedor", "Proveedor de prueba"], ["Cliente", "Cliente de prueba"],
    ["RFC del cliente", "XAXX010101000"], ["Método de pago", "PPD"], ["Moneda", "MXN"],
    header, ...items,
    ["Subtotal", 100], ["IVA", 16], ["Total", total],
  ]);
  const header = ["Clave Unidad", "Clave Concepto", "Concepto", "Cantidad", "Precio Unitario", "Importe"];
  addAlternative("Anterior", header, [["E48", "72101500", "Mantenimiento", 2, 50, 100]], 116);
  addAlternative("Otra distribución",
    ["SKU", "Description", "Qty", "Unit Price", "Amount"],
    [["12345678", "Revisión general\nDetalle", 1, 100, 100]], 116);
  addAlternative("Inconsistente", header, [["E48", "72101500", "No cuadra", 2, 70, 100]], 116);
  const mixed = new File([await batch.xlsx.writeBuffer()], "varias-ordenes.xlsx");
  const copies = await prepareOrdenCompraAttachments(mixed, uploadLimit);
  assert.equal(copies.length, 3);
  assert.match(copies[2].error, /comprobar las partidas/);
  for (const [index, { attachment, parsed, sheetName }] of copies.slice(0, 2).entries()) {
    assert.ok(attachment.size < uploadLimit);
    assert.equal(parsed.total, 116);
    assert.equal(parsed.proveedorNombre, "Proveedor de prueba");
    assert.equal(parsed.tipoFactura, "PPD");

    const output = new ExcelJS.Workbook();
    await output.xlsx.load(await attachment.arrayBuffer());
    assert.deepEqual(output.worksheets.map((sheet) => sheet.name), ["Orden de Compra"]);
    assert.equal(sheetName, index === 0 ? "Anterior" : "Otra distribución");
    const [onlySheet] = output.worksheets;
    assert.equal(onlySheet.getCell("H12").value, "Concepto");
    assert.equal(onlySheet.getCell("Q13").result, 100);
    assert.equal(onlySheet.getCell("D13").value ?? "", index === 0 ? "72101500" : "");
    if (index === 1) {
      assert.equal(onlySheet.getCell("H13").value, "Revisión general\nDetalle");
      assert.equal(onlySheet.getCell("G13").value, "12345678");
    }
  }
  const municipal = new ExcelJS.Workbook();
  const oldLayout = municipal.addWorksheet("Orden de Compra");
  const legacyCells = {
    A1: "Orden de Compra", A3: "PROVEEDOR:", C3: "Proveedor QA",
    A7: "Razón Social:", C7: "Municipio QA", A8: "RFC:", C8: "ABC850101A49",
    A9: "Régimen Fiscal:", C9: "Régimen QA", A16: "Método de Pago:", C16: "PPD",
    A17: "Moneda", C17: "MXN", A18: "Forma de Pago", C18: "99", A19: "Uso de CFDI:", C19: "G03",
    A23: "Nota:", B23: "Conservar esta nota", E23: "Subtotal:", F23: 100,
    E24: "Tasa", F24: 0.16, E25: "IVA:", F25: 16, E26: "Total:", F26: 116,
  };
  for (const [address, value] of Object.entries(legacyCells)) oldLayout.getCell(address).value = value;
  oldLayout.mergeCells("A3:B4");
  oldLayout.mergeCells("C8:D8");
  oldLayout.mergeCells("C9:D9");
  oldLayout.mergeCells("C17:D17");
  oldLayout.mergeCells("B23:D26");
  oldLayout.getRow(21).values = ["Cantidad", "Clave Unidad", "Clave Concepto", "Concepto", "Precio Unitario", "Importe"];
  oldLayout.getRow(22).values = [1, "E48", "72101500", "Mantenimiento", 100, 100];

  const municipalFile = new File([await municipal.xlsx.writeBuffer()], "municipal.xlsx");
  const [original] = await parseOrdenCompraWorkbookFile(municipalFile);
  const [generated] = await prepareOrdenCompraAttachments(municipalFile, uploadLimit);
  assert.ok(generated.attachment, generated.error);
  for (const result of [original, generated.parsed]) {
    assert.equal(result.clienteNombre, "Municipio QA");
    assert.equal(result.rfc, "ABC850101A49");
    assert.equal(result.proveedorNombre, "Proveedor QA");
    assert.equal(result.tipoFactura, "PPD");
    assert.equal(result.moneda, "MXN");
    assert.equal(result.conceptoPrincipal, "Mantenimiento");
    assert.equal(result.total, 116);
  }
  const municipalLight = new ExcelJS.Workbook();
  await municipalLight.xlsx.load(await generated.attachment.arrayBuffer());
  assert.equal(municipalLight.worksheets[0].getCell("A27").value, "Conservar esta nota");
  console.log("PASS orden municipal con celdas combinadas, cliente, RFC, PPD y nota");

  // Plantilla real de Trostre/Acier: la fila "Nota:" va vacía junto a "Subtotal:" y el total trae fracciones de centavo.
  for (const [name, subtotal, iva, total, expected] of [
    ["trostre-nota-vacia", 43103.45, 6896.55, 50000, 50000],
    ["acier-total-con-fraccion", 84482.76, 13517.2416, 98000.0016, 98000],
  ]) {
    const real = new ExcelJS.Workbook();
    const realSheet = real.addWorksheet("OC");
    for (const [address, value] of Object.entries({
      A1: "Orden de Compra", A3: "PROVEEDOR:", C3: "Proveedor QA",
      A7: "Razón Social:", C7: "Cliente QA", A8: "RFC:", C8: "ABC850101A49",
      A16: "Método de Pago:", C16: "PUE", A17: "Moneda", C17: "MXN", A18: "Forma de Pago", C18: "99", A19: "Uso de CFDI:", C19: "G03",
      A23: "Nota:", E23: "Subtotal:", F23: subtotal, E24: "Tasa", F24: 0.16, E25: "IVA:", F25: iva, E26: "TOTAL:", F26: total,
    })) realSheet.getCell(address).value = value;
    realSheet.getRow(21).values = ["Cantidad", "Clave Unidad", "Clave Concepto", "Concepto", "Precio Unitario", "Importe"];
    realSheet.getRow(22).values = [1, "E48", "72141702", "Renta de barreras", subtotal, subtotal];
    const realFile = new File([await real.xlsx.writeBuffer()], `${name}.xlsx`);
    const [light] = await prepareOrdenCompraAttachments(realFile, uploadLimit);
    assert.ok(light.attachment, `${name}: ${light.error}`);
    assert.equal(light.parsed.total, expected, name);
    assert.equal(light.parsed.clienteNombre, "Cliente QA", name);
    const lightBook = new ExcelJS.Workbook();
    await lightBook.xlsx.load(await light.attachment.arrayBuffer());
    assert.notEqual(lightBook.worksheets[0].getCell("A27").value, "Subtotal:", `${name}: la nota no debe copiar la etiqueta Subtotal`);
  }
  console.log("PASS copia ligera con fila Nota vacía y total con fracción de centavo");

  const classified = await applyOcUploadClassification(attachment, uploadLimit, async lines => {
    assert.deepEqual(lines.map(line => line.description), ["Servicio de prueba", "Segunda partida de prueba"]);
    return [{ line: 1, productCode: "81112100", unitCode: "E48", method: "GENERAL_SAT_CLASS" },
      { line: 2, productCode: "81112101", unitCode: "E48", method: "EXACT_CATALOG_DESCRIPTION" }];
  });
  const ready = new ExcelJS.Workbook();
  await ready.xlsx.load(await classified.arrayBuffer());
  const readySheet = ready.worksheets[0];
  assert.equal(readySheet.getCell("D13").value, "81112100");
  assert.equal(readySheet.getCell("B13").value, "E48");
  assert.equal(readySheet.getCell("D14").value, null);
  assert.equal(readySheet.getCell("H13").value, "Servicio de prueba");
  assert.equal(readySheet.getCell("Q28").result, 116);
  await applyOcUploadClassification(classified, uploadLimit, async (lines) => {
    assert.deepEqual(lines.map(line => line.description), ["Segunda partida de prueba"]);
    return [];
  });
  await assert.rejects(prepareOrdenCompraAttachment(new File(["contenido"], "orden.pdf"), uploadLimit), /\.xlsx/);
  // La copia ligera es una mejora: si falla, se conserva el archivo original y la subida continúa.
  const pdf = new File(["contenido"], "orden.pdf");
  const pdfResult = await prepareOrdenCompraForUpload(pdf, uploadLimit, async () => []);
  // CSV y PDF se aceptan como siempre: suben el original y no es un aviso de error.
  assert.equal(pdfResult.file, pdf);
  assert.equal(pdfResult.fallbackReason, undefined);
  const csv = new File(["a,b\n1,2"], "orden.csv");
  const csvResult = await prepareOrdenCompraForUpload(csv, uploadLimit, async () => []);
  assert.equal(csvResult.file, csv);
  assert.equal(csvResult.fallbackReason, undefined);
  const emptyBook = new ExcelJS.Workbook();
  emptyBook.addWorksheet("Hoja").getCell("A1").value = "sin partidas";
  const emptyFile = new File([await emptyBook.xlsx.writeBuffer()], "vacia.xlsx");
  const emptyResult = await prepareOrdenCompraForUpload(emptyFile, uploadLimit, async () => []);
  assert.equal(emptyResult.file, emptyFile);
  assert.ok(emptyResult.fallbackReason);
  const classifierDown = await prepareOrdenCompraForUpload(attachment, uploadLimit, async () => { throw new Error("sin red"); });
  assert.equal(classifierDown.file, attachment);
  assert.match(classifierDown.fallbackReason, /sin red/);
  const healthy = await prepareOrdenCompraForUpload(attachment, uploadLimit, async () => []);
  assert.equal(healthy.fallbackReason, undefined);
  console.log("PASS fallback al archivo original cuando falla la copia ligera");
  console.log("PASS copia ligera con plantilla nueva y anterior, varias hojas, validación de partidas y rechazo de otros formatos");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
