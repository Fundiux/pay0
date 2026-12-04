import type { DataValidation, Workbook, Worksheet } from "exceljs";
import { applyCanonicalIqFormat, iqSubtotalRow, iqVisualSignature, IQ_CANONICAL_SHEET } from "./iqCanonicalOcFormat";
import { isNewIqOrdenCompraLayout, parseOrdenCompraFile, parseOrdenCompraSheets, type ParsedOrdenCompra } from "./ordenCompraParser";
import { normalizeOrdenCompraSheetKey } from "./ordenCompraTotalResolver";
import { loadSpreadsheetWorkbook, readSpreadsheetWorksheet } from "./spreadsheetReader";
import { normalizeOcLabel, OC_BLOCKING_ISSUES, OC_NOTE_LABEL, parseLocaleAmount, recognizeOcFromRows, roundCents } from "../../functions/src/modules/solicitudDocuments/ocRecognition";

const IQ_CATALOGS = new Set(["CP", "REGIMEN", "USO", "CLAVEUNIDAD", "CLAVEPRODSERV", "DESCRIPCIONES", "IVA"]);
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function cellContents(sheet: Worksheet) {
  const cells: unknown[][] = [];
  sheet.eachRow((row) => row.eachCell((cell) => {
    // ExcelJS removes redundant escapes from numeric formats on XLSX reload.
    const numFmt = (cell.numFmt || "General").replace(/\\([()])/g, "$1");
    cells.push([cell.address, cell.value, numFmt, cell.note]);
  }));
  return JSON.stringify(cells);
}

const preparedCopies = new WeakMap<File, ParsedOrdenCompra>();

function compactIqSheet(workbook: Workbook, sheet: Worksheet, hiddenSheetNames: string[]) {
  if (hiddenSheetNames.some((name) => !IQ_CATALOGS.has(normalizeOrdenCompraSheetKey(name)))) {
    throw new Error("La OC contiene hojas ocultas adicionales que PAY0 no puede quitar con seguridad.");
  }
  // Remove the other orders only from this copy. They are processed separately in bulk.
  for (const sibling of workbook.worksheets) {
    if (sibling.id !== sheet.id) workbook.removeWorksheet(sibling.id);
  }
  const catalogNames = new Set([
    ...hiddenSheetNames,
    ...workbook.definedNames.model.map(({ name }) => name),
  ].map((name) => name.toUpperCase()));
  const usesCatalog = (formula: string) => {
    if (/^"[^"]*"$/.test(formula)) return false;
    const tokens = formula.toUpperCase().match(/[\p{L}_][\p{L}\d_.]*/gu) ?? [];
    return /[!\[]/.test(formula) || tokens.some((token) => catalogNames.has(token));
  };
  sheet.eachRow((row) => row.eachCell((cell) => {
    const formula = cell.formula;
    if (cell.master !== cell || !formula) return;
    if (!usesCatalog(formula) && !/^TODAY\(\)$/i.test(formula)) return;

    const savedValue = cell.result;
    if (savedValue == null || (typeof savedValue === "object" && "error" in savedValue)) {
      throw new Error(`La celda ${cell.address} necesita un resultado guardado en Excel antes de reducir la OC.`);
    }
    cell.value = savedValue;
  }));
  workbook.definedNames.model = [];
  // ExcelJS exposes the worksheet-wide validation map without declaring it in its types.
  const validations = (sheet as Worksheet & { dataValidations: { model: Record<string, DataValidation> } }).dataValidations.model;
  for (const [cell, rule] of Object.entries(validations)) {
    if (rule.formulae?.some((value) => typeof value === "string" && usesCatalog(value))) delete validations[cell];
  }
}

function readCells(sheet: Worksheet) {
  const rows: string[][] = [];
  sheet.eachRow((row, index) => {
    const values: string[] = [];
    row.eachCell((cell) => {
      if (cell.master !== cell) return;
      if (cell.formula && (cell.result == null || typeof cell.result === "object" && !(cell.result instanceof Date))) {
        throw new Error(`La celda ${cell.address} necesita un resultado guardado en Excel.`);
      }
      const value = cell.formula ? cell.result : cell.value;
      values[Number(cell.col) - 1] = value instanceof Date ? value.toISOString().slice(0, 10) : cell.text;
    });
    rows[index - 1] = values;
  });
  return rows;
}

function iqLineHeader(rows: string[][]) {
  const header = rows.findIndex((row) => normalizeOcLabel(row?.[7]) === "CONCEPTO" &&
    normalizeOcLabel(row[13]) === "CANTIDAD" && normalizeOcLabel(row[15]) === "PRECIO UNITARIO" &&
    normalizeOcLabel(row[16]) === "IMPORTE");
  if (header < 0) throw new Error("No se encontró la tabla de partidas de la OC.");
  return header;
}

function verifyIqLineAmounts(rows: string[][]) {
  const header = iqLineHeader(rows);
  let count = 0;
  let sum = 0;
  let subtotal: number | null = null;
  for (const row of rows.slice(header + 1)) {
    if (!row) continue;
    if (normalizeOcLabel(row[14]) === "SUBTOTAL") {
      subtotal = parseLocaleAmount(row[16]);
      break;
    }
    const [description, quantity, price, amount] = [row[7], row[13], row[15], row[16]];
    const qty = parseLocaleAmount(quantity);
    const unitPrice = parseLocaleAmount(price);
    const line = parseLocaleAmount(amount);
    if (!description?.trim() && !qty && !unitPrice && !line && !row[3] && !row[6]) continue;
    if (!description?.trim() || qty === null || qty <= 0 || unitPrice === null || line === null ||
      Math.abs(roundCents(qty * unitPrice) - roundCents(line)) > Math.max(0.02, qty * 0.005)) {
      throw new Error("Una partida de la OC no tiene descripción, cantidad o importe verificable.");
    }
    count++;
    sum += line;
  }
  if (!count || subtotal === null || Math.abs(roundCents(sum) - subtotal) > Math.max(0.01, count * 0.005) + 1e-9) {
    throw new Error("La suma de las partidas de la OC no coincide con el subtotal.");
  }
}

function labelledValue(rows: string[][], labels: RegExp) {
  for (const row of rows) {
    if (!row) continue;
    for (const [index, cell] of row.entries()) {
      if (!cell) continue;
      const [label, inline] = cell.split(/:(.*)/s);
      if (labels.test(normalizeOcLabel(label))) {
        const value = inline?.trim() || row.slice(index + 1).find((entry) => entry?.trim())?.trim();
        // A missing value must not consume the adjacent field's label.
        if (value && !/^(?:NUMERO (?:INTERIOR|EXTERIOR)|NUM (?:INT|EXT)|CIUDAD|LOCALIDAD|MUNICIPIO(?: DELEGACION)?|ESTADO|COLONIA|C P|CP|CODIGO POSTAL|REGIMEN FISCAL|USO (?:DEL? )?CFDI|METODO DE PAGO|FORMA DE PAGO|RFC|R F C|RAZON SOCIAL|FECHA|SUBTOTAL|TASA|IVA|TOTAL|MONEDA)$/.test(normalizeOcLabel(value))) return value;
      }
    }
  }
  return "";
}

// An empty "Nota:" cell must not capture the next label of the totals block ("Subtotal:", "IVA:", ...).
function noteValue(rows: string[][]) {
  const note = labelledValue(rows, OC_NOTE_LABEL);
  return /^(?:SUBTOTAL|TASA|IVA|TOTAL|DESCUENTO|RETENCION)(?: |$)/.test(normalizeOcLabel(note)) ? "" : note;
}

async function rebuildInIqLayout(rows: string[][], sheetName: string) {
  const recognition = recognizeOcFromRows(rows, "XLSX", {}, { preserveGridValues: true });
  const candidate = recognition.candidate;
  if (!candidate || recognition.issues.some((issue) => OC_BLOCKING_ISSUES.has(issue) || issue === "TABLE_HEADER_NOT_FOUND") ||
      candidate.total === null || candidate.subtotal === null || candidate.iva === null) {
    throw new Error("PAY0 no pudo comprobar las partidas y el total de esta hoja de la OC. Motivo: " + (recognition.issues.filter(issue => OC_BLOCKING_ISSUES.has(issue) || issue === "TABLE_HEADER_NOT_FOUND").join(", ") || "IMPORTES_INCOMPLETOS"));
  }
  if (recognition.issues.includes("IVA_DERIVED") && recognition.issues.includes("IVA_RATE_UNUSUAL")) {
    throw new Error("PAY0 no pudo identificar el IVA de la orden.");
  }
  if (candidate.retention) throw new Error("La OC contiene retenciones que requieren revisión antes de convertirla a IQ.");

  const ExcelJS = await import("exceljs");
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  const firstItem = 13;
  const subtotalRow = iqSubtotalRow(candidate.items.length);
  const ivaRow = subtotalRow + 1;
  const totalRow = subtotalRow + 2;
  // Shifted IQ sheets still have recognizable provider/client section markers.
  // Limit metadata searches to the appropriate section when both are present.
  const marker = (row: string[] | undefined, name: string) => {
    const populated = (row || []).filter(value => value?.trim());
    return populated.length === 1 && normalizeOcLabel(populated[0]).replace(/\s/g, "") === name;
  };
  const supplierMarker = rows.findIndex(row => marker(row, "PROVEEDOR"));
  const customerMarker = rows.findIndex((row, index) => index > supplierMarker && marker(row, "CLIENTE"));
  const sectioned = supplierMarker >= 0 && customerMarker > supplierMarker;
  const supplierRows = sectioned ? rows.slice(supplierMarker + 1, customerMarker) : rows;
  const customerRows = sectioned ? rows.slice(customerMarker + 1) : rows;
  const providerRfc = (sectioned ? labelledValue(supplierRows, /^(?:RFC|R F C)$/) : "") || labelledValue(rows, /^(?:R F C|RFC) (?:DEL )?(?:PROVEEDOR|EMISOR)$|^SUPPLIER (?:RFC|TAX ID)$/);
  const explicitClientRfc = (sectioned ? labelledValue(customerRows, /^(?:RFC|R F C)$/) : "") || labelledValue(rows, /^(?:R F C|RFC) (?:DEL )?(?:CLIENTE|RECEPTOR|COMPRADOR)$|^CUSTOMER (?:RFC|TAX ID)$/);
  const clientRfc = explicitClientRfc || (candidate.rfcs.length === 1 && candidate.clientRfc !== providerRfc ? candidate.clientRfc : "");

  for (const range of [
    "A1:Q1", "A3:Q3", "A4:B4", "C4:O4", "A6:Q6", "A7:B7", "C7:I7", "K7:L7", "N7:Q7",
    "A8:B8", "C8:H8", "N8:Q8", "A9:B9", "E9:H9", "J9:L9", "N9:Q9", "A10:B10", "C10:H10", "J10:L10", "N10:Q10",
    "B12:C12", "D12:F12", "H12:M12", `A${subtotalRow}:M${subtotalRow}`, `A${ivaRow}:M${totalRow}`,
    `N${ivaRow}:N${totalRow}`, `O${subtotalRow}:P${subtotalRow}`, `O${ivaRow}:P${ivaRow}`, `O${totalRow}:P${totalRow}`,
  ]) sheet.mergeCells(range);

  const cells = {
    A1: "ORDEN DE COMPRA", A3: "P R O V E E D O R :", A4: "Razón Social",
    C4: (sectioned ? labelledValue(supplierRows, /^RAZON SOCIAL$/) : "") || labelledValue(rows, /^(?:(?:NOMBRE|RAZON SOCIAL|EMPRESA) (?:DEL )?)?(?:PROVEEDOR|EMISOR)$|^(?:SUPPLIER|VENDOR|SELLER)(?: NAME)?$/) || labelledValue(rows, /^P R O V E E D O R$/),
    P4: "Fecha", Q4: candidate.date,
    A6: "C L I E N T E :", A7: "Razón Social",
    C7: labelledValue(customerRows, /^(?:RAZON SOCIAL (?:DEL )?CLIENTE|CLIENTE|NOMBRE (?:DEL )?CLIENTE|BILL TO|CUSTOMER|COMPRADOR)$/) || labelledValue(customerRows, /^RAZON SOCIAL$/) || candidate.clientName,
    J7: "R.F.C.", K7: clientRfc,
    M7: "Régimen Fiscal", N7: labelledValue(rows, /^(?:REGIMEN FISCAL(?: (?:DEL )?(?:CLIENTE|RECEPTOR))?|TAX REGIME)$/),
    A8: "Calle", C8: labelledValue(rows, /^(?:CALLE|DOMICILIO|DIRECCION) (?:DEL )?(?:CLIENTE|RECEPTOR)$|^(?:CALLE|BILLING ADDRESS)$/),
    I8: "Núm. Ext.", J8: labelledValue(rows, /^(?:NUMERO|NUM|NO) (?:EXTERIOR|EXT)$/),
    K8: "Núm. int.", L8: labelledValue(rows, /^(?:NUMERO|NUM|NO) (?:INTERIOR|INT)$/),
    M8: "Uso del CFDI", N8: labelledValue(rows, /^USO (?:DEL? )?CFDI$/),
    A9: "Código postal", C9: labelledValue(rows, /^(?:CODIGO POSTAL|C P|CP|ZIP CODE)(?: (?:DEL )?(?:CLIENTE|RECEPTOR))?$/),
    D9: "Colonia", E9: labelledValue(rows, /^COLONIA$/), I9: "Municipio", J9: labelledValue(rows, /^(?:MUNICIPIO(?: DELEGACION)?|ALCALDIA)$/),
    M9: "Método de Pago", N9: candidate.paymentMethod,
    A10: "Localidad", C10: labelledValue(rows, /^(?:LOCALIDAD|CIUDAD)$/), I10: "Estado", J10: labelledValue(rows, /^ESTADO$/),
    M10: "Forma de Pago", N10: labelledValue(rows, /^(?:FORMA DE PAGO|FORMA PAGO|PAYMENT FORM)$/),
    A12: "No.", B12: "Unidad de Medida", D12: "Clave Productos y Servicios", G12: "No. de Identificación",
    H12: "Concepto", N12: "Cantidad", O12: "Tasa IVA", P12: "Precio Unitario", Q12: "Importe",
    [`A${subtotalRow}`]: "OBSERVACIONES",
    [`A${ivaRow}`]: [candidate.number ? `OC ${candidate.number}` : "", noteValue(rows)].filter(Boolean).join("\n"),
    [`N${subtotalRow}`]: "Moneda", [`O${subtotalRow}`]: "Subtotal", [`Q${subtotalRow}`]: roundCents(candidate.subtotal),
    [`N${ivaRow}`]: recognition.issues.includes("CURRENCY_ASSUMED_MXN") ? "" : candidate.currency,
    [`O${ivaRow}`]: "IVA", [`Q${ivaRow}`]: roundCents(candidate.iva),
    [`O${totalRow}`]: "Total", [`Q${totalRow}`]: roundCents(candidate.total),
  };
  for (const [address, value] of Object.entries(cells)) sheet.getCell(address).value = value === "" ? null : value;
  candidate.items.forEach((item, index) => {
    const row = firstItem + index;
    for (const [first, last] of [["B", "C"], ["D", "F"], ["H", "M"]]) {
      sheet.mergeCells(`${first}${row}:${last}${row}`);
    }
    sheet.getCell(`A${row}`).value = index + 1;
    sheet.getCell(`B${row}`).value = item.unit;
    sheet.getCell(`D${row}`).value = item.productCode;
    sheet.getCell(`G${row}`).value = item.identifier || null;
    sheet.getCell(`H${row}`).value = item.description;
    sheet.getCell(`H${row}`).alignment = { wrapText: true, vertical: "middle" };
    sheet.getCell(`N${row}`).value = item.quantity;
    sheet.getCell(`O${row}`).value = item.taxRate || null;
    sheet.getCell(`P${row}`).value = item.unitPrice;
    sheet.getCell(`Q${row}`).value = item.amount;
  });
  applyCanonicalIqFormat(sheet, subtotalRow, firstItem + candidate.items.length - 1);
  return { workbook, sheet, expectedTotal: roundCents(candidate.total) };
}

async function writeLightCopy(file: File, workbook: Workbook, sheet: Worksheet, maxBytes: number) {
  const expected = cellContents(sheet);
  const expectedMerges = [...sheet.model.merges].sort().join(",");
  const expectedVisual = sheet.name === IQ_CANONICAL_SHEET && sheet.pageSetup.printArea ? iqVisualSignature(sheet) : null;
  const bytes = await workbook.xlsx.writeBuffer();
  if (bytes.byteLength > maxBytes) {
    throw new Error("La copia ligera de la OC excede el límite de 1 MB.");
  }
  const attachment = new File([bytes as ArrayBuffer], file.name, { type: XLSX_TYPE, lastModified: file.lastModified });
  const { workbook: verifiedWorkbook } = await loadSpreadsheetWorkbook(attachment);
  const [verified] = verifiedWorkbook.worksheets;
  if (verifiedWorkbook.worksheets.length !== 1 || !verified || verified.name !== sheet.name ||
    cellContents(verified) !== expected || [...verified.model.merges].sort().join(",") !== expectedMerges) {
    throw new Error("PAY0 no pudo verificar que la copia conserve los datos y las partidas de la OC.");
  }
  if (expectedVisual !== null && iqVisualSignature(verified) !== expectedVisual) {
    throw new Error("La copia ligera no conservó la presentación del formato oficial IQ.");
  }
  const [parsed] = parseOrdenCompraSheets(attachment, [readSpreadsheetWorksheet(verified)]);
  if (!parsed || !(parsed.total > 0)) {
    throw new Error(parsed?.warnings.join(" ") || "La copia ligera no tiene un total verificable.");
  }
  preparedCopies.set(attachment, parsed);
  return { attachment, parsed };
}

type PreparedSheet =
  | { sheetName: string; attachment: File; parsed: ParsedOrdenCompra; error?: never }
  | { sheetName: string; error: string; attachment?: never; parsed?: never };

async function prepareSheets(file: File, maxBytes: number, allowMultiple: boolean): Promise<PreparedSheet[]> {
  if (!/\.xlsx$/i.test(file.name)) throw new Error("La orden de compra debe ser un Excel .xlsx.");
  const { workbook, hiddenSheetNames } = await loadSpreadsheetWorkbook(file, { visibleOnly: true });
  const worksheets = workbook.worksheets.filter((sheet) => sheet.state === "visible");
  if (!worksheets.length) throw new Error("El Excel no tiene una hoja visible con la orden de compra.");
  if (!allowMultiple && worksheets.length !== 1) {
    throw new Error("El Excel tiene varias hojas visibles. Usa la carga masiva para preparar una copia por orden.");
  }
  const results: PreparedSheet[] = [];
  for (const source of worksheets) {
    try {
      if (source.rowCount > 50000 || source.columnCount > 256) {
        throw new Error("La hoja de la OC excede el límite de 50,000 filas o 256 columnas.");
      }
      const rows = readCells(source);
      // The IQ title alone is not enough to identify the exact layout:
      // users can move columns, rows or totals. Only compact in place when
      // the complete structural anchors match; otherwise read by labels and
      // rebuild the canonical output.
      const header = rows.findIndex(row => normalizeOcLabel(row?.[7]) === "CONCEPTO" &&
        normalizeOcLabel(row?.[13]) === "CANTIDAD" && normalizeOcLabel(row?.[15]) === "PRECIO UNITARIO" &&
        normalizeOcLabel(row?.[16]) === "IMPORTE");
      const subtotalIndex = rows.findIndex((row, index) => index > header && normalizeOcLabel(row?.[14]) === "SUBTOTAL");
      const exactIqGrid = header === 11 && subtotalIndex > header &&
        normalizeOcLabel(rows[subtotalIndex + 1]?.[14]) === "IVA" &&
        normalizeOcLabel(rows[subtotalIndex + 2]?.[14]) === "TOTAL";
      if (exactIqGrid && isNewIqOrdenCompraLayout((address) => source.getCell(address).text)) {
        verifyIqLineAmounts(rows);
        // A mixed workbook must keep the original worksheets available for the next order.
        const copy = worksheets.length === 1 ? workbook : (await loadSpreadsheetWorkbook(file, { visibleOnly: true })).workbook;
        const sheet = copy.getWorksheet(source.name)!;
        compactIqSheet(copy, sheet, hiddenSheetNames);
        let lastItem = 12;
        for (let index = header + 1; index < subtotalIndex; index++) {
          if (rows[index]?.[7]?.trim()) lastItem = index + 1;
        }
        applyCanonicalIqFormat(sheet, subtotalIndex + 1, lastItem);
        results.push({ sheetName: source.name, ...await writeLightCopy(file, copy, sheet, maxBytes) });
      } else {
        const rebuilt = await rebuildInIqLayout(rows, source.name);
        const prepared = await writeLightCopy(file, rebuilt.workbook, rebuilt.sheet, maxBytes);
        if (Math.abs(prepared.parsed.total - rebuilt.expectedTotal) > 1e-9) {
          throw new Error("El total de la copia ligera no coincide con el total de la orden.");
        }
        results.push({ sheetName: source.name, ...prepared });
      }
    } catch (error) {
      results.push({ sheetName: source.name, error: error instanceof Error ? error.message : "No se pudo preparar la OC." });
    }
  }
  return results;
}

export function prepareOrdenCompraAttachments(file: File, maxBytes: number) {
  return prepareSheets(file, maxBytes, true);
}

export async function prepareOrdenCompraAttachment(file: File, maxBytes: number): Promise<File> {
  const { attachment } = await prepareOrdenCompraWithPreview(file, maxBytes);
  return attachment;
}

export async function prepareOrdenCompraWithPreview(file: File, maxBytes: number) {
  // CSV and PDF orders are uploaded as they are; only Excel orders get a light copy.
  if (!/\.xlsx$/i.test(file.name)) {
    if (file.size > maxBytes) throw new Error("El archivo excede el limite de 1 MB.");
    return { attachment: file, parsed: await parseOrdenCompraFile(file) };
  }
  const parsed = preparedCopies.get(file);
  if (parsed && file.size <= maxBytes) return { attachment: file, parsed };
  const [result] = await prepareSheets(file, maxBytes, false);
  if (!result.attachment) throw new Error(result.error);
  return result;
}

type OcUploadLine = { productCode: string; unit: string; description: string };
type OcUploadClassification = { line: number; productCode?: string; unitCode?: string; method?: string; selection?: string };

export async function applyOcUploadClassification(
  file: File,
  maxBytes: number,
  classify: (lines: OcUploadLine[]) => Promise<OcUploadClassification[]>,
) {
  const { workbook } = await loadSpreadsheetWorkbook(file);
  const [sheet] = workbook.worksheets;
  const rows = readCells(sheet);
  const lines: (OcUploadLine & { row: number })[] = [];
  for (let index = iqLineHeader(rows) + 1; index < rows.length; index++) {
    const row = rows[index];
    if (normalizeOcLabel(row?.[14]) === "SUBTOTAL") break;
    if (row?.[7]?.trim()) {
      lines.push({ row: index + 1, productCode: row[3] || "", unit: row[1] || "", description: row[7] });
    }
  }
  if (lines.length > 500 || lines.every(line => line.productCode.trim())) return file;

  // Unusually long descriptions remain in the file and are evaluated by the server during finalization.
  const candidates = lines.filter(line => !line.productCode.trim() && line.description.length <= 1000 && line.unit.length <= 100);
  if (!candidates.length) return file;
  const classifications = await classify(candidates.map(({ productCode, unit, description }) => ({ productCode, unit, description })));
  let changed = false;
  for (const { line, productCode, unitCode, method } of classifications) {
    const target = candidates[line - 1];
    if (!["GENERAL_CATALOG_FAMILY", "GENERAL_SAT_CLASS", "BEST_MATCH", "GENERAL_FALLBACK"].includes(String(method)) || !target || !productCode || !/^\d{8}$/.test(productCode) || !unitCode || !/^[A-Z0-9]{2,3}$/.test(unitCode)) continue;
    sheet.getCell(`D${target.row}`).value = productCode;
    if (!target.unit.trim()) sheet.getCell(`B${target.row}`).value = unitCode;
    changed = true;
  }
  return changed ? (await writeLightCopy(file, workbook, sheet, maxBytes)).attachment : file;
}

export type OrdenCompraUploadCopy = { file: File; fallbackReason?: string };

// The light copy is an improvement, never a requirement: any failure keeps the original file so the OC is still registered.
export async function prepareOrdenCompraForUpload(
  file: File,
  maxBytes: number,
  classify: (lines: OcUploadLine[]) => Promise<OcUploadClassification[]>,
): Promise<OrdenCompraUploadCopy> {
  // CSV and PDF are normal: they upload as they are, without a warning.
  if (!/\.xlsx$/i.test(file.name)) return { file };
  try {
    const attachment = await prepareOrdenCompraAttachment(file, maxBytes);
    return { file: await applyOcUploadClassification(attachment, maxBytes, classify) };
  } catch (error) {
    return { file, fallbackReason: error instanceof Error ? error.message : "No se pudo preparar la copia ligera de la OC." };
  }
}
