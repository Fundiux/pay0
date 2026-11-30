import { createHash } from "crypto";
import { operationTiming } from "../../utils/operationTiming";
import * as admin from "firebase-admin";
import { openBoundedWorkbook, createWorkbookStructureBudget, WorkbookLimitError } from "../../utils/boundedZip";
import { logActivity, logActivityTx } from "../../utils/logActivity";
import { HttpsError } from "firebase-functions/v2/https";
import { MAX_SOLICITUD_DOCUMENT_SIZE_BYTES, buildSolicitudDocumentStoragePath, getSolicitudDocumentTypeLabel, normalizeSolicitudDocumentType, sanitizeDocumentLabel, sanitizeFilename } from "./domain";
import { OC_IQ_REVIEW_MESSAGE } from "./ocIqReview";
import { enqueueIqCreationForSolicitud } from "../iq/solicitudCreateQueueCallables";
import { finalizeSolicitudDocumentVersionTx } from "./lifecycle";
import { linkSolicitudToMaterialityOperationCore } from "../materiality/service";
import { ensureAutomaticFacturamaDraftForSolicitud } from "../facturama/service";
import { classifyOcCompanySatLines } from "../facturama/companyCatalog";
import { belongsToPay0Dispatch } from "../facturama/issuerGuard";
import { generateCotizacionForSolicitudCore } from "../cotizaciones/callables";
import { generateConstanciaRecepcionForSolicitudCore } from "../constancias/service";
import { requireClientOperationalAccess } from "../clientDelegations/access";
import { isOcTemplateHelp } from "../../utils/ocTemplateText";
import { findSatFiscalRegime } from "../facturama/satReceiverRules";
import { candidateToCommercialMetadata, decodeTextDocument, parseDelimitedText, parseLocaleAmount, recognitionLogEntry, recognitionSummary, recognizeOcFromRows, recognizeOcFromText, type OcRecognitionResult, type OcSourceFormat, type OcValidationContext } from "./ocRecognition";
import { extractOcSemantically } from "./ocSemanticExtraction";

if (!admin.apps.length) admin.initializeApp();

const db = admin.firestore();
function isSolicitudIqTerminalForReplacementH4D58H(solicitud: Record<string, unknown>): boolean {
  if (solicitud.iqTerminalLocked === true) return true;
  if (solicitud.iqSolicitudTerminalLocked === true) return true;

  const text = [
    solicitud.status,
    solicitud.iqStatus,
    solicitud.iqReconciliationStatus,
    solicitud.iqTerminalStatus,
  ].map((value) => String(value || "")).join(" ").toUpperCase();

  return text.includes("RECHAZ") ||
    text.includes("REJECT") ||
    text.includes("CANCEL");
}

function buildSolicitudIqReplacementUnlockPatchH4D58H(input: {
  solicitud: Record<string, unknown>;
  uploadId: string;
  documentType: string;
  uid: string;
}): Record<string, unknown> {
  if (input.documentType !== "ORDEN_COMPRA") return {};
  if (!isSolicitudIqTerminalForReplacementH4D58H(input.solicitud)) return {};

  const previousIqId = String(input.solicitud.iqId || input.solicitud.iqFolio || "").trim();

  return {
    status: "PROCESANDO",

    iqPreviousTerminalIqId: previousIqId || null,
    iqPreviousTerminalStatus: input.solicitud.iqStatus || input.solicitud.iqReconciliationStatus || input.solicitud.iqTerminalStatus || null,
    iqPreviousTerminalUnlockedByUploadId: input.uploadId,

    iqId: FieldValue.delete(),
    iqFolio: FieldValue.delete(),

    iqStatus: "READY_FOR_NEW_IQ_FOLIO",
    iqReconciliationStatus: "RESET_BY_NEW_OC",
    iqCreationStatus: "READY_FOR_RECREATE",
    iqCreateQueueStatus: "PENDING_NEW_OC",

    iqTerminalLocked: false,
    iqSolicitudTerminalLocked: false,
    iqTerminalUnlockedAt: FieldValue.serverTimestamp(),
    iqTerminalUnlockedBy: input.uid,
    iqTerminalUnlockUploadId: input.uploadId,
    iqTerminalUnlockDocumentType: input.documentType,
    iqTerminalUnlockReason: "Nueva OC subida; se habilita crear nuevo folio IQ de solicitud.",

    iqAutomationOmitted: false,
    iqFollowupStatus: "PENDING_NEW_FOLIO",
    iqSyncUpdatedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}
// H4_D58H_B1_SOLICITUD_DOC_UNLOCK_HELPERS
const FieldValue = admin.firestore.FieldValue;

function requireAuthLike(request: any): string {
  const uid = request?.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "No autenticado.");
  }
  return String(uid);
}

async function getUser(uid: string): Promise<any> {
  const snap = await db.doc(`users/${uid}`).get();
  if (snap.exists) return snap.data() || {};
  return null;
}

function getRole(user: any): string {
  return String(user?.role || "").trim().toLowerCase();
}

function getUsername(user: any, uid: string): string {
  return String(user?.username || user?.displayName || user?.email || uid || "").trim();
}

function getRootIdFromUser(user: any, uid: string): string {
  return String(user?.rootId || uid || "").trim();
}


type FacturaXmlMetadata = {
  facturaSerie: string | null;
  facturaFolio: string | null;
  facturaDisplay: string | null;
  facturaUuid: string | null;
  facturaSubtotal: number | null;
  facturaTotal: number | null;
  facturaMetodoPago: string | null;
  facturaMoneda: string | null;
  facturaFecha: string | null;
  fiscalItems: Array<{ quantity: number; unit: string; productCode: string; description: string }>;
};

type OcFiscalMetadata = {
  productCode: string; unitCode: string; description: string; quantity: number;
  clientName: string; clientRfc: string; clientAddress: string;
  cfdiUse: string; fiscalRegime: string; postalCode: string;
  paymentMethod: string; paymentForm: string; currency: string;
  deliveryLocation: string;
  items: OcLineItem[];
  subtotal?: number; iva?: number; total?: number;
  /** OC issue date as YYYY-MM-DD, or "" when the OC does not state one. */
  date: string;
  /** OC number when the OC states one, or "". */
  number: string;
  /** Present only when the tolerant layer (not the deterministic reader) produced the data. */
  recognition?: ReturnType<typeof recognitionLogEntry>;
};

export type OcLineItem = { quantity: number; unit: string; productCode: string; description: string; unitPrice: number | null; amount: number | null };

/** Excel stores dates as serial days since 1899-12-30; Mexican text dates are day first. */
export function parseOcDate(raw: string): string {
  const value = String(raw || "").trim();
  const iso = (year: number, month: number, day: number) => {
    const at = new Date(Date.UTC(year, month - 1, day));
    return at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day && year >= 2000 && year <= 2100
      ? at.toISOString().slice(0, 10) : "";
  };
  const serial = value.match(/^(\d{5})(?:\.\d+)?\b/);
  if (serial) {
    const at = new Date(Date.UTC(1899, 11, 30) + Number(serial[1]) * 86_400_000);
    return iso(at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate());
  }
  const isoText = value.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (isoText) return iso(Number(isoText[1]), Number(isoText[2]), Number(isoText[3]));
  const dayFirst = value.match(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})\b/);
  if (dayFirst) return iso(Number(dayFirst[3].length === 2 ? `20${dayFirst[3]}` : dayFirst[3]), Number(dayFirst[2]), Number(dayFirst[1]));
  return "";
}

function xmlValue(value: string) { return String(value || "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").trim(); }
function excelColumn(reference: string) { let value = 0; for (const char of String(reference || "").match(/[A-Z]+/i)?.[0]?.toUpperCase() || "") value = value * 26 + char.charCodeAt(0) - 64; return value; }

function parseNewIqTemplateRows(rows: string[][]): OcFiscalMetadata | undefined {
  const label = (value?: string) => (value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase();
  const section = (name: string) => rows.findIndex((row) => label(row[0]).replace(/[\s:]/g, "") === name);
  const supplierSection = section("PROVEEDOR");
  const clientSection = section("CLIENTE");
  const header = rows.findIndex((row) =>
    label(row[7]) === "CONCEPTO" && label(row[13]) === "CANTIDAD" &&
    label(row[15]) === "PRECIO UNITARIO" && label(row[16]) === "IMPORTE",
  );
  if (
    label(rows[0]?.[0]) !== "ORDEN DE COMPRA" || supplierSection < 0 ||
    clientSection <= supplierSection || header <= clientSection ||
    !rows.some((row) => label(row[12]) === "METODO DE PAGO")
  ) return undefined;

  const clientRows = rows.slice(clientSection + 1, header);
  const fiscalRow = clientRows.find((row) => label(row[0]) === "RAZON SOCIAL");
  const summaryStart = rows.findIndex((row, index) => index > header && ["SUBTOTAL", "IVA", "TOTAL"].includes(label(row[14])));
  const items: OcLineItem[] = [];
  for (const row of rows.slice(header + 1, summaryStart < 0 ? undefined : summaryStart)) {
    const description = String(row[7] || "").trim();
    const statedQuantity = parseLocaleAmount(row[13]);
    const unitPrice = parseLocaleAmount(row[15]);
    const statedAmount = parseLocaleAmount(row[16]);
    if (!description && !row[3] && !statedQuantity && !unitPrice && !statedAmount) continue;
    const quantity = statedQuantity ?? 0;
    const amount = statedAmount ?? (unitPrice !== null && quantity > 0
      ? Math.round(Number((quantity * unitPrice * 100).toPrecision(12))) / 100
      : null);
    items.push({
      quantity,
      unit: label(row[1]).match(/^[A-Z0-9]{2,3}\b/)?.[0] || "",
      productCode: String(row[3] || "").trim().match(/^\d{8}\b/)?.[0] || "",
      description,
      unitPrice: unitPrice ?? (amount !== null && quantity > 0 ? Math.round(amount / quantity * 10000) / 10000 : null),
      amount,
    });
  }

  const firstItem = items.find((item) => item.productCode && item.unit) || items[0];
  const fiscalField = (name: string) => clientRows.find((row) => label(row[12]) === name)?.[13] || "";
  const streetRow = clientRows.find((row) => label(row[0]) === "CALLE");
  const postalRow = clientRows.find((row) => label(row[0]) === "CODIGO POSTAL");
  const localityRow = clientRows.find((row) => label(row[0]) === "LOCALIDAD");
  const postalCode = postalRow?.[2]?.match(/^\d{5}\b/)?.[0] || "";
  const clientAddress = [
    [streetRow?.[2], streetRow?.[9], streetRow?.[11]].filter(Boolean).join(" "),
    postalRow?.[4],
    localityRow?.[2],
    postalRow?.[9] !== localityRow?.[2] ? postalRow?.[9] : "",
    localityRow?.[9],
    postalCode ? `CP ${postalCode}` : "",
  ].filter(Boolean).join(", ");
  const subtotalRow = rows.find((row, index) => index > header && label(row[14]) === "SUBTOTAL");
  const vatRow = rows.find((row, index) => index > header && label(row[14]) === "IVA");
  const totalRow = rows.find((row, index) => index > header && label(row[14]) === "TOTAL");
  return {
    productCode: firstItem?.productCode || "",
    unitCode: firstItem?.unit || "",
    description: firstItem?.description || "",
    quantity: firstItem?.quantity ?? 0,
    clientName: fiscalRow?.[2] || "",
    clientRfc: label(fiscalRow?.[10]),
    clientAddress,
    cfdiUse: label(fiscalField("USO DEL CFDI")).match(/^[A-Z]\d{2}\b/)?.[0] || "",
    fiscalRegime: findSatFiscalRegime(label(fiscalRow?.[13]).match(/^\d{3}\b/)?.[0]),
    postalCode,
    paymentMethod: label(fiscalField("METODO DE PAGO")).match(/^(PUE|PPD)\b/)?.[0] || "",
    paymentForm: label(fiscalField("FORMA DE PAGO")).match(/^\d{2}\b/)?.[0] || "",
    currency: label(vatRow?.[13]).match(/^[A-Z]{3}\b/)?.[0] || "",
    deliveryLocation: clientAddress,
    items,
    subtotal: parseLocaleAmount(subtotalRow?.[16]) ?? undefined,
    iva: parseLocaleAmount(vatRow?.[16]) ?? undefined,
    total: parseLocaleAmount(totalRow?.[16]) ?? undefined,
    date: parseOcDate(rows.find((row) => label(row[15]) === "FECHA")?.[16] || ""),
    number: "",
  };
}

async function readOcFiscalMetadata(bucket: any, storagePath: string): Promise<OcFiscalMetadata | null> {
  // Fetch one extra byte so an oversized object is rejected before full allocation.
  const [buffer] = await bucket.file(storagePath).download({ start: 0, end: MAX_SOLICITUD_DOCUMENT_SIZE_BYTES });
  return parseOcFiscalMetadataBuffer(buffer);
}

/** Pure parser used by the upload flow and by emulator/fixture verification. */
export async function parseOcFiscalMetadataBuffer(buffer: Buffer, commercial = false, diagnostics?: Record<string, unknown>, quotationLines = false): Promise<OcFiscalMetadata | null> {
  try {
  const zip = openBoundedWorkbook(buffer), budget = createWorkbookStructureBudget();
  const sharedXml = await zip.readText("xl/sharedStrings.xml");
  const shared: string[] = [];
  for (const match of sharedXml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)) { budget.sharedString(); shared.push(xmlValue(match[1])); }
  const sheetNames = zip.sheetNames;
  const parseRows = async (sheetName: string): Promise<string[][]> => {
    const sheet = await zip.readText(sheetName);
    const parsed: string[][] = [];
    for (const row of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      budget.row();
      const values: string[] = [];
      // Ignore self-closing cells from merged ranges. The former expression
      // treated `<c .../>` as an opening tag and then consumed the next real
      // cell, shifting values such as regimen, CP and uso CFDI one column.
      for (const cell of row[1].matchAll(/<c\b([^>]*[^/])>([\s\S]*?)<\/c>/g)) {
        const reference = cell[1].match(/\br="([A-Z]+\d+)"/)?.[1] || "";
        budget.cell(reference, true);
        const raw = cell[2].match(/<v[^>]*>([\s\S]*?)<\/v>/)?.[1] || cell[2].match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1] || "";
        values[excelColumn(reference) - 1] = cell[1].includes('t="s"') ? shared[Number(raw)] || "" : xmlValue(raw);
      }
      if (values.some(Boolean)) parsed.push(values);
    }
    return parsed;
  };
  let rows: string[][] = [];
  for (const sheetName of sheetNames) {
    const candidate = await parseRows(sheetName);
    const hasOcTable = candidate.some(row => row.some(cell => String(cell || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().trim() === "CANTIDAD"));
    if (hasOcTable) { rows = candidate; break; }
    if (!rows.length) rows = candidate;
  }
  if (!rows.length) return null;
  const newIq = parseNewIqTemplateRows(rows);
  if (newIq) {
    const { items, subtotal, iva, total, currency } = newIq;
    const commercialValid = items.length > 0 && items.every((item) => item.description && item.quantity > 0) &&
      subtotal !== undefined && iva !== undefined && total !== undefined && total > 0 &&
      Math.abs(subtotal + iva - total) <= 0.01 && currency === "MXN";
    if (diagnostics) Object.assign(diagnostics, { items: items.length, itemDescriptions: items.map((item) => !!item.description), subtotal, iva, total, currency, commercialValid });
    if (quotationLines) return items.length ? newIq : null;
    return (commercial ? commercialValid : newIq.productCode && newIq.unitCode) ? newIq : null;
  }
  const normalized = (value: unknown) => String(value || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toUpperCase().replace(/[.:;_\-/\\]+/g, " ").replace(/\s+/g, " ").trim();
  // Canonical OCs use merged cells. The value may be in a later physical cell,
  // so never assume it is column C; read every cell following the matched label.
  const field = (label: string) => {
    const target = normalized(label);
    const row = rows.find(item => item.some(cell => normalized(cell).startsWith(target)));
    if (!row) return "";
    const labelIndex = row.findIndex(cell => normalized(cell).startsWith(target));
    return row.slice(Math.max(0, labelIndex + 1)).filter(cell => cell && !isOcTemplateHelp(cell)).join(" ");
  };
  // OC templates vary in the literal heading (CLAVE SAT, CLAVE PROD SERV,
  // CLAVE CONCEPTO, etc.).  Detect the semantic table, never its coordinates
  // nor one exact heading spelling.
  const isCodeHeader = (value: unknown) => /\b(CLAVE\s*(SAT|PROD|PRODUCTO|CONCEPTO|SERV)|CODIGO\s*SAT)\b/.test(normalized(value));
  const isDescriptionHeader = (value: unknown) => /\b(DESCRIPCION|CONCEPTO|PRODUCTO|SERVICIO)\b/.test(normalized(value));
  const header = rows.findIndex(row => row.some(cell => normalized(cell) === "CANTIDAD" || normalized(cell) === "CANT.") && row.some(isDescriptionHeader) && row.some(isCodeHeader));
  const headerRow = header >= 0 ? rows[header] || [] : [];
  const headerIndex = (test: (value: unknown) => boolean) => headerRow.findIndex(test);
  const quantityIndex = headerIndex(cell => /\bCANT(ID|IDAD)?\b/.test(normalized(cell)));
  const unitIndex = headerIndex(cell => /\b(CLAVE\s*)?UNIDAD\b/.test(normalized(cell)));
  const conceptIndex = headerIndex(isCodeHeader);
  // "Clave Concepto" contains the word Concepto, but it is the SAT code
  // column.  It must never win over the actual Concepto/Descripcion column.
  const descriptionIndex = headerIndex(cell => isDescriptionHeader(cell) && !isCodeHeader(cell));
  // Some templates leave the unit price heading blank; the unit price is then
  // derived from the line amount so a quote never loses its line pricing.
  const unitPriceIndex = headerIndex(cell => /\b(PRECIO|P UNITARIO|V UNITARIO|VALOR UNITARIO|COSTO UNITARIO)\b/.test(normalized(cell)));
  const amountIndex = headerIndex(cell => /^(IMPORTE|MONTO)\b/.test(normalized(cell)));
  const parseQuantity = (value: unknown) => Number(String(value || "1").replace(/[^0-9.,-]/g, "").replace(",", ".")) || 1;
  const parseMoney = (value: unknown): number | null => {
    const text = String(value ?? "").replace(/[$,\s]/g, "");
    const parsed = text ? Number(text) : NaN;
    return Number.isFinite(parsed) ? parsed : null;
  };
  const rowsAfterHeader = header >= 0 ? rows.slice(header + 1) : rows;
  const items: OcLineItem[] = [];
  for (const row of rowsAfterHeader) {
    const rowText = row.map(normalized).filter(Boolean).join(" ");
    if (/\b(SUBTOTAL|TOTAL|IVA|IMPUESTO|RETENCION)\b/.test(rowText)) {
      if (items.length) break;
      continue;
    }
    // Algunos formatos canónicos traen visualmente invertidos "Clave Unidad"
    // y "Clave Concepto". La coordenada/encabezado es una pista, pero la
    // clasificación fiscal se reconoce por su forma: ocho dígitos SAT.
    // Nunca se debe dejar de buscar la clave válida sólo porque la celda
    // indicada por el encabezado contiene una unidad como E48.
    const headerProductCode = String(row[conceptIndex] || "").trim().match(/^\d{8}$/)?.[0] || "";
    const productCode = headerProductCode || String(row.find(cell => /^\d{8}$/.test(String(cell || "").trim())) || "").trim();
    if (!productCode && !commercial) continue;
    const headerUnit = String(row[unitIndex] || "").trim();
    const unitCandidate = /^[A-Z0-9]{2,3}$/i.test(headerUnit) ? headerUnit : String(row.find(cell => /^[A-Z0-9]{2,3}$/i.test(String(cell || "").trim()) && !/^\d{2,3}$/.test(String(cell || "").trim())) || "").trim();
    const unit = unitCandidate.toUpperCase();
    const description = String(row[descriptionIndex] || "").replace(/\s+/g, " ").trim().slice(0, 1000)
      || row.filter(cell => /[A-Za-zÁÉÍÓÚÑáéíóúñ]/.test(String(cell || "")) && !isCodeHeader(cell)).map(cell => String(cell).trim()).sort((a, b) => b.length - a.length)[0] || "";
    // Template rows left at quantity 0 with no concept are not lines.
    if (commercial && !description && !Number(String(row[quantityIndex] || "").replace(/[^0-9.]/g, ""))) continue;
    const quantity = parseQuantity(row[quantityIndex]);
    const statedUnitPrice = unitPriceIndex >= 0 ? parseMoney(row[unitPriceIndex]) : null;
    // A workbook saved without recalculation keeps "=B23*H23" with no cached
    // value; the amount is then the quantity times the stated unit price.
    const statedAmount = amountIndex >= 0 ? parseMoney(row[amountIndex]) : null;
    const amount = statedAmount ?? (statedUnitPrice !== null && quantity > 0 ? Math.round(Number((quantity * statedUnitPrice * 100).toPrecision(12))) / 100 : null);
    const unitPrice = statedUnitPrice ?? (amount !== null && quantity > 0 ? Math.round((amount / quantity) * 10000) / 10000 : null);
    items.push({ quantity, unit, productCode, description: String(description).replace(/\s+/g, " ").trim().slice(0, 1000), unitPrice, amount });
  }
  const firstItem = items.find(item => item.productCode && item.unit) || items[0];
  const code = firstItem?.productCode || "";
  const unit = firstItem?.unit || "";
  const description = firstItem?.description || "";
  const quantity = firstItem?.quantity || 1;
  // Some supplier templates preserve the fiscal value in a merged cell. Keep
  // the semantic label lookup first, then search the full OC text as a safe
  // structural fallback rather than relying on a particular adjacent cell.
  const fullOcText = rows.flat().map(cell => String(cell || "")).join(" ");
  // The numeric code is read only from the labelled field: searched across the
  // whole sheet it picked up prices. Regime names are specific enough for that.
  const regimeField = field("REGIMEN FISCAL:");
  const regimeText = normalized(regimeField || fullOcText);
  const regime = findSatFiscalRegime(regimeField)
    || (regimeText.includes("GENERAL DE LEY DE PERSONAS MORALES") ? "601" : "")
    || (regimeText.includes("PERSONAS MORALES CON FINES NO LUCRATIVOS") ? "603" : "")
    || (regimeText.includes("ACTIVIDADES EMPRESARIALES Y PROFESIONALES") ? "612" : "")
    || (regimeText.includes("INCORPORACION FISCAL") ? "621" : "")
    || (regimeText.includes("SIMPLIFICADO DE CONFIANZA") ? "626" : "");
  // A postal code must be tied to its label. Searching the complete sheet can
  // accidentally select an Excel date serial such as 46283.
  const postal = (field("C.P.") || field("CODIGO POSTAL")).match(/\b\d{5}\b/)?.[0] || "";
  const cfdiRaw = field("USO DE CFDI:") || fullOcText;
  const cfdiText = normalized(cfdiRaw);
  const cfdiUse = cfdiRaw.match(/\b[A-Z]\d{2}\b/)?.[0]
    || (cfdiText.includes("GASTOS EN GENERAL") ? "G03" : "")
    || (cfdiText.includes("ADQUISICION DE MERCANCIAS") ? "G01" : "")
    || (cfdiText.includes("DEVOLUCIONES DESCUENTOS O BONIFICACIONES") ? "G02" : "");
  const paymentMethod = field("METODO DE PAGO:").match(/\b(?:PUE|PPD)\b/)?.[0] || "";
  const paymentFormField = field("FORMA DE PAGO");
  // Prefer the explicit code at the beginning of the labelled OC field. This
  // avoids confusing 03 Transferencia with another numeric value elsewhere.
  const paymentForm = paymentFormField.match(/^\s*(0[1-9]|[12]\d|30|31)\b/)?.[1] || paymentFormField.match(/\b(?:0[1-9]|[12]\d|30|31)\b/)?.[0] || "";
  const currency = field("MONEDA").match(/\b[A-Z]{3}\b/)?.[0] || "";
  const amount = (label: string) => {
    const row = rows.find(cells => cells.some(cell => normalized(cell) === label));
    if (!row) return NaN;
    const index = row.findIndex(cell => normalized(cell) === label);
    const value = row.slice(index + 1).map(cell => Number(String(cell || "").replace(/[$,\s]/g, ""))).find(Number.isFinite);
    return value ?? NaN;
  };
  const subtotal = amount("SUBTOTAL"), iva = amount("IVA"), total = amount("TOTAL");
  const clientName = field("RAZON SOCIAL:") || field("RAZON SOCIAL");
  const clientRfc = (field("RFC:") || field("RFC")).match(/[A-Z&Ñ]{3,4}\d{6}[A-Z0-9]{3}/i)?.[0] || "";
  const addressParts = [
    field("CALLE"), field("NUMERO EXTERIOR"), field("NUMERO INTERIOR"),
    field("COLONIA"), field("MUNICIPIO / DELEGACION"), field("CIUDAD"), field("ESTADO"), postal ? `CP ${postal}` : "",
  ].filter(Boolean);
  const clientAddress = addressParts.join(", ");
  const deliveryLocation = field("LUGAR DE ENTREGA") || field("LUGAR ENTREGA") || field("LUGAR DE PRESTACION") || field("DOMICILIO DE ENTREGA") || clientAddress;
  const date = parseOcDate(field("FECHA"));
  // Only an explicitly labelled short identifier counts as the OC number; a
  // fiscal UUID or free text is never promoted to the quote reference.
  const number = ["NO DE ORDEN", "NUMERO DE ORDEN", "NO ORDEN", "ORDEN DE COMPRA NO", "NO OC", "OC NO", "FOLIO"]
    .map(label => field(label).trim().split(/\s+/)[0] || "")
    .find(value => /^[A-Z0-9-]{1,30}$/i.test(value) && /\d/.test(value)) || "";
  // The OC supplies commercial quote data. Fiscal document classification
  // is validated independently from the invoice XML.
  const commercialValid = items.length > 0 && items.every(item => item.description && item.quantity > 0) &&
    Number.isFinite(subtotal) && Number.isFinite(iva) && Number.isFinite(total) && total > 0 &&
    Math.abs(subtotal + iva - total) <= 0.01 && currency === "MXN";
  if (diagnostics) Object.assign(diagnostics, { items: items.length, itemDescriptions: items.map(item => !!item.description), subtotal, iva, total, currency, commercialValid });
  const metadata = { productCode: code, unitCode: unit, description, quantity, clientName, clientRfc, clientAddress, cfdiUse, fiscalRegime: regime, postalCode: postal, paymentMethod, paymentForm, currency, deliveryLocation, items, subtotal, iva, total, date, number };
  if (quotationLines) return items.length ? metadata : null;
  return (commercial ? commercialValid : code && unit) ? metadata : null;
  } catch (error) {
    if (error instanceof WorkbookLimitError) throw new HttpsError("invalid-argument", "El Excel es invalido o excede los limites de procesamiento.");
    throw error;
  }
}

/** Commercial extraction permits missing SAT codes; fiscal consumers keep the strict default. */
export async function parseOcCommercialMetadataBuffer(buffer: Buffer, diagnostics?: Record<string, unknown>): Promise<OcFiscalMetadata | null> {
  return parseOcFiscalMetadataBuffer(buffer, true, diagnostics);
}

/**
 * Quote source read straight from the active OC file: priced lines, totals,
 * date and number. It does not require currency or SAT codes, because the
 * quotation only mirrors the commercial terms; validation happens in the
 * quotation module.
 */
export async function readOcQuotationLines(storagePath: string, context: OcValidationContext = {}): Promise<OcFiscalMetadata | null> {
  const [buffer] = await admin.storage().bucket().file(storagePath).download({ start: 0, end: MAX_SOLICITUD_DOCUMENT_SIZE_BYTES });
  return parseOcQuotationLinesBuffer(buffer, context);
}

/**
 * Deterministic quotation lines first; their output is returned untouched
 * whenever every line is priced. Only an OC the deterministic reader cannot
 * price (or cannot read: CSV, PDF, other layouts) goes to the tolerant layer,
 * and only an ACCEPTED tolerant result replaces it. The semantic layer never
 * feeds a quotation directly.
 */
export async function parseOcQuotationLinesBuffer(buffer: Buffer, context: OcValidationContext = {}): Promise<OcFiscalMetadata | null> {
  const strict = isZipBuffer(buffer) ? await parseOcFiscalMetadataBuffer(buffer, true, undefined, true) : null;
  if (strict && strict.items.every(item => item.amount !== null)) return strict;
  const recognition = await recognizeOcBuffer(buffer, context, { semantic: false }).catch(error => {
    if (!strict && error instanceof HttpsError) throw error;
    console.warn("OC_RECOGNITION_FAILED", error instanceof Error ? error.name : "UnknownError");
    return null;
  });
  if (recognition?.status === "ACCEPTED" && recognition.candidate)
    return { ...candidateToCommercialMetadata(recognition.candidate), recognition: recognitionLogEntry(recognition) };
  return strict;
}

const isZipBuffer = (buffer: Buffer) => Buffer.isBuffer(buffer) && buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
const isPdfBuffer = (buffer: Buffer) => Buffer.isBuffer(buffer) && buffer.subarray(0, 5).toString("latin1") === "%PDF-";
let pdfTextParser: ((buffer: Buffer) => Promise<{ text?: string }>) | null = null;

type OcRecognitionSource = { format: OcSourceFormat; rows?: string[][]; text: string };

/** Every sheet of a workbook as text rows, through the same bounded ZIP reader. */
async function readWorkbookRowsForRecognition(buffer: Buffer): Promise<string[][]> {
  const zip = openBoundedWorkbook(buffer), budget = createWorkbookStructureBudget();
  const sharedXml = await zip.readText("xl/sharedStrings.xml");
  const shared: string[] = [];
  for (const match of sharedXml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)) { budget.sharedString(); shared.push(xmlValue(match[1])); }
  const rows: string[][] = [];
  for (const sheetName of zip.sheetNames) {
    const sheet = await zip.readText(sheetName);
    for (const row of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      budget.row();
      const values: string[] = [];
      for (const cell of row[1].matchAll(/<c\b([^>]*[^/])>([\s\S]*?)<\/c>/g)) {
        const reference = cell[1].match(/\br="([A-Z]+\d+)"/)?.[1] || "";
        budget.cell(reference, true);
        const raw = cell[2].match(/<v[^>]*>([\s\S]*?)<\/v>/)?.[1] || cell[2].match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1] || "";
        const column = excelColumn(reference) - 1;
        if (column >= 0) values[column] = cell[1].includes('t="s"') ? shared[Number(raw)] || "" : xmlValue(raw);
      }
      // Template help cells are blanked, not removed, so columns stay aligned.
      if (values.some(Boolean)) rows.push(Array.from(values, value => value && !isOcTemplateHelp(value) ? value : ""));
    }
    rows.push([]);
  }
  return rows;
}

async function ocRecognitionSource(buffer: Buffer): Promise<OcRecognitionSource | null> {
  if (isZipBuffer(buffer)) {
    try {
      const rows = await readWorkbookRowsForRecognition(buffer);
      return { format: "XLSX", rows, text: rows.map(row => row.filter(Boolean).join(" | ")).filter(Boolean).join("\n") };
    } catch (error) {
      if (error instanceof WorkbookLimitError) throw new HttpsError("invalid-argument", "El Excel es invalido o excede los limites de procesamiento.");
      throw error;
    }
  }
  if (isPdfBuffer(buffer)) {
    try {
      if (!pdfTextParser) pdfTextParser = require("pdf-parse");
      const parsed = await pdfTextParser!(buffer);
      const text = String(parsed?.text || "");
      return text.replace(/\s/g, "").length >= 20 ? { format: "PDF", text } : null;
    } catch { return null; }
  }
  const text = decodeTextDocument(buffer);
  if (!text) return null;
  const rows = parseDelimitedText(text);
  const multiColumn = rows.filter(row => row.filter(cell => cell.trim()).length > 1).length;
  return multiColumn >= Math.max(2, rows.filter(row => row.some(cell => cell.trim())).length * 0.3)
    ? { format: "CSV", rows, text: rows.map(row => row.filter(Boolean).join(" | ")).join("\n") }
    : { format: "TEXT", text };
}

/**
 * Tolerant (and, when enabled, semantic) recognition of an OC the
 * deterministic reader did not accept. Logs reason codes only.
 */
export async function recognizeOcBuffer(buffer: Buffer, context: OcValidationContext, options: { semantic?: boolean } = {}): Promise<OcRecognitionResult | null> {
  const source = await ocRecognitionSource(buffer);
  if (!source) return null;
  let result = source.rows ? recognizeOcFromRows(source.rows, source.format, context) : recognizeOcFromText(source.text, source.format, context);
  if (result.status !== "ACCEPTED" && options.semantic !== false) {
    const semantic = await extractOcSemantically(source.text, source.format, context).catch(() => null);
    if (semantic && (semantic.status === "ACCEPTED" || result.status === "UNREADABLE")) result = semantic;
  }
  console.info("OC_RECOGNITION", recognitionLogEntry(result));
  return result;
}

/** Figures the tolerant layer must reconcile with: solicitud total, client RFC, issuer RFC. */
async function ocValidationContext(solicitud: any, rootId: string): Promise<OcValidationContext> {
  const total = Number(solicitud?.total || solicitud?.monto || solicitud?.amount);
  const clientId = String(solicitud?.clienteId || solicitud?.clientId || "").trim();
  const companyId = String(solicitud?.companyId || solicitud?.empresaId || "").trim();
  const [clientSnap, companySnap] = await Promise.all([
    clientId ? db.collection("clients").doc(clientId).get().catch(() => null) : Promise.resolve(null),
    companyId ? db.collection("companies").doc(companyId).get().catch(() => null) : Promise.resolve(null),
  ]);
  const client: any = clientSnap?.exists && clientSnap.get("rootId") === rootId ? clientSnap.data() || {} : {};
  const company: any = companySnap?.exists && companySnap.get("rootId") === rootId ? companySnap.data() || {} : {};
  return {
    solicitudTotal: Number.isFinite(total) && total > 0 ? total : null,
    registeredClientRfc: String(client.rfc || client.fiscalProfile?.rfc || "") || null,
    companyRfc: String(company.rfc || solicitud?.companyRfc || solicitud?.empresaRfc || "") || null,
  };
}

function cleanCfdiText(value: any): string {
  return String(value || "").trim();
}

function readXmlAttribute(tag: string, attr: string): string {
  const escaped = attr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rx = new RegExp("\\s" + escaped + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", "i");
  const match = rx.exec(tag || "");
  return cleanCfdiText((match && (match[1] || match[2])) || "");
}

function findXmlTag(xml: string, localName: string): string {
  const rx = new RegExp("<(?:[A-Za-z0-9_]+:)?" + localName + "\\b[^>]*>", "i");
  const match = rx.exec(xml || "");
  return match ? match[0] : "";
}

function toCfdiNumber(value: string): number | null {
  const num = Number(String(value || "").replace(/,/g, "").trim());
  return Number.isFinite(num) ? num : null;
}

function buildFacturaDisplay(serie: string, folio: string, uuid: string): string {
  const cleanSerie = cleanCfdiText(serie);
  const cleanFolio = cleanCfdiText(folio);
  const cleanUuid = cleanCfdiText(uuid);

  if (cleanFolio) {
    if (cleanSerie && !cleanFolio.toUpperCase().startsWith(cleanSerie.toUpperCase())) {
      return cleanSerie + cleanFolio;
    }
    return cleanFolio;
  }

  return cleanUuid;
}

export function parseFacturaFiscalItems(xml: string) {
  return Array.from(xml.matchAll(/<(?:[A-Za-z0-9_]+:)?Concepto\b[^>]*>/gi)).map(([tag]) => ({
    quantity: Number(readXmlAttribute(tag, "Cantidad")),
    unit: readXmlAttribute(tag, "ClaveUnidad").toUpperCase(),
    productCode: readXmlAttribute(tag, "ClaveProdServ"),
    description: readXmlAttribute(tag, "Descripcion").slice(0, 1000),
  }));
}

function parseFacturaXmlMetadata(xml: string): FacturaXmlMetadata | null {
  const comprobanteTag = findXmlTag(xml, "Comprobante");
  if (!comprobanteTag) return null;

  const timbreTag = findXmlTag(xml, "TimbreFiscalDigital");

  const facturaSerie = cleanCfdiText(readXmlAttribute(comprobanteTag, "Serie")) || null;
  const facturaFolio = cleanCfdiText(readXmlAttribute(comprobanteTag, "Folio")) || null;
  const facturaUuid = cleanCfdiText(readXmlAttribute(timbreTag, "UUID")).toUpperCase() || null;
  const facturaSubtotal = toCfdiNumber(readXmlAttribute(comprobanteTag, "SubTotal"));
  const facturaTotal = toCfdiNumber(readXmlAttribute(comprobanteTag, "Total"));
  const facturaMetodoPago = cleanCfdiText(readXmlAttribute(comprobanteTag, "MetodoPago")).toUpperCase() || null;
  const facturaMoneda = cleanCfdiText(readXmlAttribute(comprobanteTag, "Moneda")).toUpperCase() || null;
  const facturaFecha = cleanCfdiText(readXmlAttribute(comprobanteTag, "Fecha")) || null;
  const facturaDisplay = cleanCfdiText(buildFacturaDisplay(facturaSerie || "", facturaFolio || "", facturaUuid || "")) || null;
  const fiscalItems = parseFacturaFiscalItems(xml);

  if (!facturaDisplay && !facturaUuid && facturaTotal === null) return null;

  return {
    facturaSerie,
    facturaFolio,
    facturaDisplay,
    facturaUuid,
    facturaSubtotal,
    facturaTotal,
    facturaMetodoPago,
    facturaMoneda,
    facturaFecha,
    fiscalItems,
  };
}

async function readFacturaXmlMetadataFromStorage(bucket: any, storagePath: string): Promise<FacturaXmlMetadata | null> {
  try {
    if (!storagePath) return null;
    const [buffer] = await bucket.file(storagePath).download();
    const xml = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer || "");
    return parseFacturaXmlMetadata(xml);
  } catch (error) {
    console.warn("[solicitudDocuments] No se pudo parsear metadata CFDI XML", error);
    return null;
  }
}
function canUploadSolicitudDocs(user: any): boolean {
  const role = getRole(user);
  if (role === "superadmin") return true;

  const modules = user?.modules || {};
  if (modules?.solicitudes?.uploadDocs === true) return true;

  return false;
}

async function loadSolicitudOrThrow(input: {
  solicitudId: string;
  uid: string;
  user: any;
  rootId: string;
}) {
  const solicitudRef = db.collection("solicitudes").doc(input.solicitudId);
  const solicitudSnap = await solicitudRef.get();

  if (!solicitudSnap.exists) {
    throw new HttpsError("not-found", "Solicitud no existe.");
  }

  const solicitud = solicitudSnap.data() || {};

  if (String(solicitud?.rootId || "") !== input.rootId) throw new HttpsError("permission-denied", "No autorizado.");
  const clientId = String(solicitud?.clienteId || solicitud?.clientId || "").trim();
  if (!clientId) throw new HttpsError("failed-precondition", "La solicitud no tiene cliente valido.");
  await requireClientOperationalAccess({
    uid: input.uid,
    role: getRole(input.user) as "superadmin" | "admin" | "operador",
    rootId: input.rootId,
    clientId,
    permission: "operateSolicitudes",
  });
  if (solicitud.isDeleted || solicitud.deletedAt || solicitud.status === "ELIMINADA") throw new HttpsError("failed-precondition", "Solicitud eliminada.");

  return {
    solicitudRef,
    solicitud,
  };
}

/** Classify the light workbook before upload. Finalization validates the stored workbook again. */
export async function classifySolicitudOcForUploadCore(request: any) {
  const uid = requireAuthLike(request);
  const user = await getUser(uid);
  if (!user || !canUploadSolicitudDocs(user)) throw new HttpsError("permission-denied", "No autorizado para subir documentos.");
  const solicitudId = String(request.data?.solicitudId || "").trim();
  const lines = request.data?.lines;
  if (!solicitudId || solicitudId.includes("/") || !Array.isArray(lines) || lines.length < 1 || lines.length > 500 ||
    lines.some(line => !line || typeof line.productCode !== "string" || line.productCode.length > 120 ||
      typeof line.unit !== "string" || line.unit.length > 100 ||
      typeof line.description !== "string" || line.description.length > 1000)) {
    throw new HttpsError("invalid-argument", "Partidas inválidas para clasificar.");
  }
  const rootId = getRootIdFromUser(user, uid);
  const { solicitud } = await loadSolicitudOrThrow({ solicitudId, uid, user, rootId });
  return classifyOcCompanySatLines({ rootId, companyId: String(solicitud.companyId || solicitud.empresaId || "").trim(), lines });
}

export async function initSolicitudDocumentUploadCore(request: any) {
  const uid = requireAuthLike(request);
  const user = await getUser(uid);

  if (!user) {
    throw new HttpsError("permission-denied", "Usuario no encontrado.");
  }

  if (!canUploadSolicitudDocs(user)) {
    throw new HttpsError("permission-denied", "No autorizado para subir documentos.");
  }

  const rootId = getRootIdFromUser(user, uid);
  const data = request.data || {};

  const solicitudId = String(data.solicitudId || "").trim();
  const originalName = String(data.originalName || data.filename || "").trim();
  const contentType = String(data.contentType || "application/octet-stream").trim();
  const sizeBytes = Number(data.sizeBytes || 0);
  const documentType = normalizeSolicitudDocumentType(data.documentType);
  const customDocumentTypeLabel = sanitizeDocumentLabel(data.customDocumentTypeLabel || data.otherDocumentTypeLabel || "");
  const documentTypeLabel =
    documentType === "OTRO" && customDocumentTypeLabel
      ? customDocumentTypeLabel
      : getSolicitudDocumentTypeLabel(documentType);

  if (!solicitudId || !originalName) {
    throw new HttpsError("invalid-argument", "solicitudId y originalName son obligatorios.");
  }

  if (documentType === "ORDEN_COMPRA" && !/\.xlsx$/i.test(originalName)) {
    throw new HttpsError("invalid-argument", "La orden de compra debe ser un Excel .xlsx.");
  }

  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new HttpsError("invalid-argument", "Tamaño de archivo inválido.");
  }

  if (sizeBytes > MAX_SOLICITUD_DOCUMENT_SIZE_BYTES) {
    throw new HttpsError("invalid-argument", "El archivo excede el limite de 1 MB.");
  }

  
  const inputSha256 = String(data.sha256 || data.fileSha256 || "").trim().toLowerCase();
  const sha256 = /^[a-f0-9]{64}$/.test(inputSha256) ? inputSha256 : "";
const { solicitud } = await loadSolicitudOrThrow({
    solicitudId,
    uid,
    user,
    rootId,
  });

  
const safeName = sanitizeFilename(originalName);
  const uploadRequestId = String(data.uploadRequestId || "").trim();
  if (uploadRequestId && !/^[a-zA-Z0-9_-]{8,128}$/.test(uploadRequestId)) throw new HttpsError("invalid-argument", "Identificador de carga invalido.");
  const uploadId = uploadRequestId
    ? createHash("sha256").update(JSON.stringify([rootId, uid, solicitudId, documentType, uploadRequestId])).digest("hex")
    : db.collection("uploads").doc().id;
  const storagePath = buildSolicitudDocumentStoragePath({ rootId, solicitudId, documentType, uploadId, originalName: safeName });

  const uploadRef = db.collection("uploads").doc(uploadId);
  await db.runTransaction(async tx => {
    const existing = await tx.get(uploadRef);
    const source = await tx.get(db.doc(`solicitudes/${solicitudId}`));
    if (!source.exists || source.get("isDeleted") || source.get("deletedAt") || source.get("status") === "ELIMINADA") throw new HttpsError("failed-precondition", "Solicitud eliminada.");
    if (existing.exists) {
      const row = existing.data()!;
      if (row.createdBy !== uid || row.solicitudId !== solicitudId || row.originalName !== originalName || row.sizeBytes !== sizeBytes || (row.sha256 || "") !== sha256) throw new HttpsError("failed-precondition", "La carga existente no coincide con el archivo.");
      return;
    }
    tx.create(uploadRef, {
    rootId,
    adminId: solicitud.adminId || rootId,
    clienteId: solicitud.clienteId || solicitud.clientId || null,
    clienteNombre: solicitud.clienteNombre || solicitud.clientName || null,
    companyId: solicitud.companyId || null,
    empresaNombre: solicitud.empresaNombre || solicitud.companyName || null,

    entityType: "solicitudes",
    entityId: solicitudId,
    solicitudId,
    solicitudFolio: solicitud.folio || null,

    documentType,
    documentTypeLabel,
    originalName,
    filename: safeName,
    contentType,
    sizeBytes,
    storagePath,

    
      sha256: sha256 || null,
      integrityHashAlgorithm: sha256 ? "SHA-256" : null,
      integritySealStatus: sha256 ? "HASH_CLIENT_REPORTED" : "NO_HASH",
      integritySealVersion: "PAY0-MATERIALIDAD-V1",
    status: "PENDING",
    active: false,
    version: null,

    createdBy: uid,
    createdUsername: getUsername(user, uid),
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  });

  return {
    ok: true,
    uploadId,
    storagePath,
    
      sha256: sha256 || null,
      integrityHashAlgorithm: sha256 ? "SHA-256" : null,
      integritySealStatus: sha256 ? "HASH_CLIENT_REPORTED" : "NO_HASH",
      integritySealVersion: "PAY0-MATERIALIDAD-V1",
    documentType,
  };
}

export async function finalizeSolicitudDocumentUploadCore(request: any) {
  const uid = requireAuthLike(request);
  const user = await getUser(uid);

  if (!user) {
    throw new HttpsError("permission-denied", "Usuario no encontrado.");
  }

  if (!canUploadSolicitudDocs(user)) {
    throw new HttpsError("permission-denied", "No autorizado para finalizar documentos.");
  }

  const rootId = getRootIdFromUser(user, uid);
  const data = request.data || {};

  const uploadId = String(data.uploadId || "").trim();
  const storagePathIn = String(data.storagePath || "").trim();

  if (!uploadId) {
    throw new HttpsError("invalid-argument", "uploadId requerido.");
  }

  const uploadRef = db.collection("uploads").doc(uploadId);
  const uploadSnap = await uploadRef.get();

  if (!uploadSnap.exists) {
    throw new HttpsError("not-found", "Upload no existe.");
  }

  const upload = uploadSnap.data() || {};

  if (String(upload.rootId || "") !== rootId) {
    throw new HttpsError("permission-denied", "No autorizado.");
  }

  const solicitudId = String(upload.solicitudId || upload.entityId || "").trim();
  const documentType = normalizeSolicitudDocumentType(upload.documentType);

  if (!solicitudId) {
    throw new HttpsError("failed-precondition", "Upload sin solicitudId.");
  }

  const { solicitud } = await loadSolicitudOrThrow({
    solicitudId,
    uid,
    user,
    rootId,
  });

  const solicitudRef = db.collection("solicitudes").doc(solicitudId);

  
if (storagePathIn && storagePathIn !== String(upload.storagePath || "")) {
    throw new HttpsError("invalid-argument", "storagePath no coincide con el registro.");
  }

  let facturaXmlMetadata: FacturaXmlMetadata | null = null;
  let ocFiscalMetadata: OcFiscalMetadata | null = null;
  let ocCommercialMetadata: OcFiscalMetadata | null = null;
  let ocRecognition: OcRecognitionResult | null = null;

  try {
    const bucket = admin.storage().bucket();
    const [exists] = await bucket.file(String(upload.storagePath || "")).exists();

    if (!exists) {
      throw new HttpsError("failed-precondition", "El archivo no existe en Storage.");
    }

    facturaXmlMetadata =
      documentType === "FACTURA_XML"
        ? await readFacturaXmlMetadataFromStorage(bucket, String(upload.storagePath || ""))
        : null;
    if (documentType === "ORDEN_COMPRA") {
      const [ocBuffer] = await bucket.file(String(upload.storagePath || "")).download({ start: 0, end: MAX_SOLICITUD_DOCUMENT_SIZE_BYTES });
      const isWorkbook = isZipBuffer(ocBuffer);
      // Layer 1: the deterministic Excel readers, unchanged.
      ocCommercialMetadata = isWorkbook ? await parseOcCommercialMetadataBuffer(ocBuffer) : null;
      ocFiscalMetadata = isWorkbook ? await parseOcFiscalMetadataBuffer(ocBuffer) : null;
      if (!ocCommercialMetadata) {
        // Layers 2-3: other layouts and formats; accepted only when they
        // reconcile with the solicitud, otherwise recorded for review.
        // A fault in these layers never blocks an upload the deterministic
        // flow would have finalized; only bounded-ZIP rejections propagate.
        ocRecognition = await recognizeOcBuffer(ocBuffer, await ocValidationContext(solicitud, rootId)).catch(error => {
          if (error instanceof HttpsError) throw error;
          console.warn("OC_RECOGNITION_FAILED", error instanceof Error ? error.name : "UnknownError");
          return null;
        });
        if (!ocRecognition && !isWorkbook) throw new HttpsError("invalid-argument", "La Orden de Compra debe ser un Excel, CSV o PDF legible.");
        if (ocRecognition?.status === "ACCEPTED" && ocRecognition.candidate) ocCommercialMetadata = candidateToCommercialMetadata(ocRecognition.candidate);
      }
    }
  } catch (e: any) {
    if (e instanceof HttpsError) throw e;
    throw new HttpsError("internal", "No se pudo verificar el archivo en Storage.");
  }

  let finalVersion = 1;
  let didFinalize = false;
  let ocRequiresIqReview = false;
  const ocCompanyId = String(solicitud.companyId || solicitud.empresaId || "").trim();
  const ocSatClassification = documentType === "ORDEN_COMPRA" && ocCommercialMetadata && upload.status === "PENDING"
    ? await classifyOcCompanySatLines({ rootId, companyId: ocCompanyId, lines: ocCommercialMetadata.items }).catch(() => ({
      status: "REVIEW_REQUIRED" as const, reason: "OC_SAT_CATALOG_READ_FAILED", lines: [],
    }))
    : null;

  await db.runTransaction(async (tx) => {
    didFinalize = false;
    const currentUpload = await tx.get(uploadRef);
    const current = currentUpload.data() || {};
    const solicitudSnapH4D58H = await tx.get(solicitudRef);
    if (!solicitudSnapH4D58H.exists || solicitudSnapH4D58H.data()?.isDeleted || solicitudSnapH4D58H.data()?.deletedAt) throw new HttpsError("failed-precondition", "La solicitud no esta disponible.");
    if (current.status === "READY" && current.active === true) {
      finalVersion = Number(current.version || 1);
      return;
    }
    if (current.status !== "PENDING") throw new HttpsError("failed-precondition", "La carga ya fue reemplazada o desactivada.");
    didFinalize = true;
    const solicitudH4D58H = solicitudSnapH4D58H.exists ? ((solicitudSnapH4D58H.data() || {}) as Record<string, unknown>) : {};
    // H4_D58H_B1_SOLICITUD_DOC_TX_READ
    finalVersion = await finalizeSolicitudDocumentVersionTx({
      tx,
      db,
      rootId,
      solicitudId,
      documentType,
      uploadId,
      uploadRef,
      mode: "update",
      readyPatch: {
        finalizedBy: uid,
        finalizedUsername: getUsername(user, uid),
        finalizedAt: FieldValue.serverTimestamp(),
        integritySealStatus: upload.sha256 ? "SEALED" : "SEALED_NO_HASH",
        integritySealedAt: FieldValue.serverTimestamp(),
        integritySealedBy: uid,
        integritySealedUsername: getUsername(user, uid),
        ...(facturaXmlMetadata ? {
          facturaSerie: facturaXmlMetadata.facturaSerie,
          facturaFolio: facturaXmlMetadata.facturaFolio,
          facturaDisplay: facturaXmlMetadata.facturaDisplay,
          facturaUuid: facturaXmlMetadata.facturaUuid,
          facturaSubtotal: facturaXmlMetadata.facturaSubtotal,
          facturaTotal: facturaXmlMetadata.facturaTotal,
          facturaMetodoPago: facturaXmlMetadata.facturaMetodoPago,
          facturaMoneda: facturaXmlMetadata.facturaMoneda,
          facturaFecha: facturaXmlMetadata.facturaFecha,
          fiscalItems: facturaXmlMetadata.fiscalItems,
        } : {}),
      },
    });

        
      if (facturaXmlMetadata) {
        tx.update(solicitudRef, {
          numFactura: facturaXmlMetadata.facturaDisplay || null,
          facturaSerie: facturaXmlMetadata.facturaSerie,
          facturaFolio: facturaXmlMetadata.facturaFolio,
          facturaDisplay: facturaXmlMetadata.facturaDisplay,
          facturaUuid: facturaXmlMetadata.facturaUuid,
          uuidCfdi: facturaXmlMetadata.facturaUuid,
          facturaSubtotal: facturaXmlMetadata.facturaSubtotal,
          facturaTotal: facturaXmlMetadata.facturaTotal,
          facturaMetodoPago: facturaXmlMetadata.facturaMetodoPago,
          facturaMoneda: facturaXmlMetadata.facturaMoneda,
          facturaFecha: facturaXmlMetadata.facturaFecha,
          facturaFiscalItems: facturaXmlMetadata.fiscalItems,
          facturaFiscalXmlUploadId: uploadId,
          facturaXmlUploadId: uploadId,
          facturaMetadataSource: "FACTURA_XML",
          facturaMetadataUpdatedAt: FieldValue.serverTimestamp(),
        });
      }
      if (ocCommercialMetadata) {
        tx.set(solicitudRef, {
          ocCommercialMetadataUploadId: uploadId,
          ocCommercialItems: ocCommercialMetadata.items,
          ocDate: ocCommercialMetadata.date || null,
          ocCommercialSubtotal: ocCommercialMetadata.subtotal,
          ocCommercialIva: ocCommercialMetadata.iva,
          ocCommercialTotal: ocCommercialMetadata.total,
          ocClientName: ocCommercialMetadata.clientName || null,
          ocClientRfc: ocCommercialMetadata.clientRfc || null,
          ocClientAddress: ocCommercialMetadata.clientAddress || null,
          ocDeliveryLocation: ocCommercialMetadata.deliveryLocation || null,
          currency: ocCommercialMetadata.currency,
          ocCommercialMetadataUpdatedAt: FieldValue.serverTimestamp(),
          replacementOcStatus: "UPLOADED", replacementRequiresOc: false,
          ...(ocRecognition ? { ocCommercialMetadataSource: `ORDEN_COMPRA_${ocRecognition.layer}_${ocRecognition.format}` }
            // A deterministic re-upload must not keep a previous tolerant label.
            : /^ORDEN_COMPRA_(TOLERANT|SEMANTIC)_/.test(String(solicitudH4D58H.ocCommercialMetadataSource || "")) ? { ocCommercialMetadataSource: FieldValue.delete() } : {}),
        }, { merge: true });
      }
      if (documentType === "ORDEN_COMPRA") {
        const sameIssuer = ocCompanyId === String(solicitudH4D58H.companyId || solicitudH4D58H.empresaId || "").trim();
        ocRequiresIqReview = !sameIssuer || !ocCommercialMetadata || ocSatClassification?.status !== "CLASSIFIED" ||
          Boolean(ocRecognition && ocRecognition.status !== "ACCEPTED");
        // Why the active OC was or was not read; reason codes and figures only.
        tx.set(solicitudRef, {
          ocIqReview: ocRequiresIqReview
            ? { uploadId, status: "REVIEW_REQUIRED", updatedAt: FieldValue.serverTimestamp() }
            : FieldValue.delete(),
          ...(ocRequiresIqReview ? {
            iqCreateQueueStatus: "REVIEW_REQUIRED_OC",
            iqCreateQueueLastError: OC_IQ_REVIEW_MESSAGE,
          } : {}),
          ocRecognition: ocRecognition
            ? { ...recognitionSummary(ocRecognition), uploadId, updatedAt: FieldValue.serverTimestamp() }
            : FieldValue.delete(),
          ocSatClassification: ocSatClassification && sameIssuer
            ? { ...ocSatClassification, uploadId, companyId: ocCompanyId, evaluatedAt: FieldValue.serverTimestamp() }
            : FieldValue.delete(),
        }, { merge: true });
      }
      if (ocFiscalMetadata) {
        tx.set(solicitudRef, {
          satProductCode: ocFiscalMetadata.productCode,
          satUnitCode: ocFiscalMetadata.unitCode,
          ocConceptDescription: ocFiscalMetadata.description || null,
          ocQuantity: ocFiscalMetadata.quantity || 1,
          ocClientName: ocFiscalMetadata.clientName || null,
          ocClientRfc: ocFiscalMetadata.clientRfc || null,
          ocClientAddress: ocFiscalMetadata.clientAddress || null,
          ocDeliveryLocation: ocFiscalMetadata.deliveryLocation || null,
          ocItems: ocFiscalMetadata.items,
          ocDate: ocFiscalMetadata.date || null,
          cfdiUse: ocFiscalMetadata.cfdiUse,
          regimenFiscalReceptor: ocFiscalMetadata.fiscalRegime,
          postalCode: ocFiscalMetadata.postalCode,
          paymentMethod: ocFiscalMetadata.paymentMethod || null,
          paymentForm: ocFiscalMetadata.paymentForm || null,
          currency: ocFiscalMetadata.currency || "MXN",
          ocFiscalMetadataSource: "ORDEN_COMPRA_XLSX",
          ocFiscalMetadataUploadId: uploadId,
          ocFiscalMetadataUpdatedAt: FieldValue.serverTimestamp(),
          replacementOcStatus: "UPLOADED",
          replacementRequiresOc: false,
        }, { merge: true });
      }
    const iqUnlockPatchH4D58H = buildSolicitudIqReplacementUnlockPatchH4D58H({
      solicitud: solicitudH4D58H,
      uploadId,
      documentType,
      uid,
    });

    if (!ocRequiresIqReview && Object.keys(iqUnlockPatchH4D58H).length > 0) {
      tx.set(solicitudRef, iqUnlockPatchH4D58H, { merge: true });
    }
    // H4_D58H_B1_SOLICITUD_DOC_UNLOCK_WRITE
logActivityTx(tx, db, {
      event: "DOCUMENTO_SOLICITUD_SUBIDO",
      rootId,
      adminId: upload.adminId || rootId,
      actorUid: uid,
      actorUsername: getUsername(user, uid),
      actorRole: getRole(user),
      entityType: "solicitudes",
      entityId: solicitudId,
      referenceId: solicitudId,
      referenceFolio: upload.solicitudFolio || solicitudId,
      referenceType: "solicitudDocument",
      description: `Documento ${upload.documentTypeLabel || getSolicitudDocumentTypeLabel(documentType)} subido a solicitud ${upload.solicitudFolio || solicitudId}.`,
      createdBy: uid,
      extra: {
        source: "docs",
        clientId: upload.clienteId || upload.clientId || null,
        clienteId: upload.clienteId || upload.clientId || null,
        clientName: upload.clienteNombre || upload.clientName || null,
        clienteNombre: upload.clienteNombre || upload.clientName || null,
        companyId: upload.companyId || null,
        empresaNombre: upload.empresaNombre || upload.companyName || null,
        documentType,
        documentTypeLabel: upload.documentTypeLabel || getSolicitudDocumentTypeLabel(documentType),
        uploadId,
      },
    });
  });

  const documentFinalizedAt = operationTiming("document_finalized_at", solicitudId);
  if (documentType === "ORDEN_COMPRA" && belongsToPay0Dispatch(rootId, solicitud.despachoId)) {
    await ensureAutomaticFacturamaDraftForSolicitud({
      auth: request.auth,
      solicitudId,
      source: "OC_UPLOAD",
    }).catch(async (error) => {
      await solicitudRef.set(
        {
          facturamaAutoDraftStatus: "ERROR",
          facturamaAutoDraftLastError: String(error?.message || error || "No se pudo preparar el borrador CFDI automatico desde la OC."),
          facturamaSyncUpdatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    });

  }

  if (didFinalize && documentType === "FIRMA_AUTORIZADA_CLIENTE") {
    await generateConstanciaRecepcionForSolicitudCore({
      auth: request.auth,
      data: {
        solicitudId,
        signatureUploadId: uploadId,
        source: "SIGNATURE_UPLOAD",
      },
    }).catch(async (error) => {
      await solicitudRef.set(
        {
          constanciaAutoGenerateStatus: "ERROR",
          constanciaAutoGenerateLastError: String(error?.message || error || "No se pudo generar la constancia automatica desde la firma."),
          constanciaAutoGenerateUpdatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    });
  }


  const materiality = await linkSolicitudToMaterialityOperationCore({
    auth: request.auth,
    data: { solicitudId },
  }).catch(async (error) => {
    await solicitudRef.set(
      {
        materialitySyncStatus: "ERROR",
        materialitySyncLastError: String(error?.message || error || "No se pudo actualizar Materialidad."),
        materialitySyncUpdatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    throw error;
  });

  if (["ORDEN_COMPRA", "FACTURA_XML"].includes(documentType) &&
      (materiality.materialityOperationId !== solicitudId || !materiality.completedTypes.includes(documentType))) {
    throw new HttpsError("failed-precondition", "Materialidad no confirma el documento obligatorio.");
  }
  operationTiming("materiality_confirmed_at", solicitudId);

  if (documentType === "ORDEN_COMPRA" && !ocRequiresIqReview) {
    await enqueueIqCreationForSolicitud({
      solicitudId,
      requestedBy: uid,
      source: "OC_UPLOAD",
    }).catch(async (error) => {
      await solicitudRef.set(
        {
          iqCreateQueueStatus: "NOT_ENQUEUED",
          iqCreateQueueLastError: String(error?.message || error || "No se pudo encolar envio al despacho."),
          iqSyncUpdatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    });

  }

  return {
    ok: true,
    uploadId,
    status: "READY",
    active: true,
    version: finalVersion,
    solicitudId,
    materialityConfirmed: true,
    documentFinalizedAt,
  };
}

/** Re-read the currently active OC without asking the user to upload it again. */
export async function reprocessActiveSolicitudOcCore(request: any) {
  const uid = requireAuthLike(request);
  const user = await getUser(uid);
  if (!user || !canUploadSolicitudDocs(user)) throw new HttpsError("permission-denied", "No autorizado para reprocesar la OC.");
  const rootId = getRootIdFromUser(user, uid);
  const solicitudId = String(request?.data?.solicitudId || "").trim();
  if (!solicitudId) throw new HttpsError("invalid-argument", "solicitudId requerido.");
  const { solicitudRef, solicitud } = await loadSolicitudOrThrow({ solicitudId, uid, user, rootId });
  const activeOc = await db.collection("uploads")
    .where("rootId", "==", rootId)
    .where("solicitudId", "==", solicitudId)
    .where("documentType", "==", "ORDEN_COMPRA")
    .where("active", "==", true)
    .limit(1)
    .get();
  if (activeOc.empty) throw new HttpsError("failed-precondition", "No existe una Orden de Compra activa para reprocesar.");
  const oc: any = activeOc.docs[0].data() || {};
  const metadata = await readOcFiscalMetadata(admin.storage().bucket(), String(oc.storagePath || ""));
  if (!metadata) throw new HttpsError("failed-precondition", "No se pudo extraer clave SAT, unidad y concepto de la OC activa.");

  await solicitudRef.set({
    satProductCode: metadata.productCode,
    satUnitCode: metadata.unitCode,
    ocConceptDescription: metadata.description || null,
    ocQuantity: metadata.quantity || 1,
    ocClientName: metadata.clientName || null,
    ocClientRfc: metadata.clientRfc || null,
    ocClientAddress: metadata.clientAddress || null,
    ocDeliveryLocation: metadata.deliveryLocation || null,
    ocItems: metadata.items,
    cfdiUse: metadata.cfdiUse,
    regimenFiscalReceptor: metadata.fiscalRegime,
    postalCode: metadata.postalCode,
    paymentMethod: metadata.paymentMethod || null,
    paymentForm: metadata.paymentForm || null,
    currency: metadata.currency || "MXN",
    ocFiscalMetadataSource: "ORDEN_COMPRA_XLSX",
    ocFiscalMetadataUploadId: activeOc.docs[0].id,
    ocFiscalMetadataUpdatedAt: FieldValue.serverTimestamp(),
    ...(belongsToPay0Dispatch(rootId, solicitud.despachoId) ? { facturamaAutoDraftStatus: "REPROCESSING_ACTIVE_OC" } : {}),
    cotizacionAutoGenerateStatus: "REPROCESSING_ACTIVE_OC",
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  if (belongsToPay0Dispatch(rootId, solicitud.despachoId))
    await ensureAutomaticFacturamaDraftForSolicitud({ auth: request.auth, solicitudId, source: "OC_UPLOAD" });
  const quote = await generateCotizacionForSolicitudCore({ auth: request.auth, data: { solicitudId, replaceExisting: true } });
  await linkSolicitudToMaterialityOperationCore({ auth: request.auth, data: { solicitudId } });
  await logActivity({
    event: "ORDEN_COMPRA_REPROCESADA",
    rootId,
    adminId: solicitud.adminId || rootId,
    actorUid: uid,
    actorUsername: getUsername(user, uid),
    actorRole: getRole(user),
    entityType: "solicitudes",
    entityId: solicitudId,
    referenceId: solicitudId,
    referenceFolio: solicitud.folio || solicitudId,
    referenceType: "solicitudDocument",
    description: `OC activa reprocesada para solicitud ${solicitud.folio || solicitudId}; se actualizaron ${belongsToPay0Dispatch(rootId, solicitud.despachoId) ? "Facturacion y Cotizacion" : "Cotizacion y Materialidad"}.`,
    createdBy: uid,
    extra: { source: "docs", activeOcUploadId: activeOc.docs[0].id, productCode: metadata.productCode, unitCode: metadata.unitCode, quotationUploadId: (quote as any).uploadId || null },
  });
  return { ok: true, activeOcUploadId: activeOc.docs[0].id, productCode: metadata.productCode, unitCode: metadata.unitCode, quote };
}

export async function deactivateSolicitudDocumentCore(request: any) {
  const uid = requireAuthLike(request);
  const user = await getUser(uid);

  if (!user) {
    throw new HttpsError("permission-denied", "Usuario no encontrado.");
  }

  if (!canUploadSolicitudDocs(user)) {
    throw new HttpsError("permission-denied", "No autorizado para desactivar documentos.");
  }

  const rootId = getRootIdFromUser(user, uid);
  const uploadId = String(request?.data?.uploadId || "").trim();

  if (!uploadId) {
    throw new HttpsError("invalid-argument", "uploadId requerido.");
  }

  const uploadRef = db.collection("uploads").doc(uploadId);
  const uploadSnap = await uploadRef.get();

  if (!uploadSnap.exists) {
    throw new HttpsError("not-found", "Documento no existe.");
  }

  const upload = uploadSnap.data() || {};

  if (String(upload.rootId || "") !== rootId) {
    throw new HttpsError("permission-denied", "No autorizado.");
  }

  const solicitudId = String(upload.solicitudId || upload.entityId || "").trim();

  const { solicitudRef } = await loadSolicitudOrThrow({
    solicitudId,
    uid,
    user,
    rootId,
  });

  
  await db.runTransaction(async tx => {
    const current = await tx.get(solicitudRef);
    tx.update(uploadRef, {
      active: false,
      status: "INACTIVE",
      deactivatedBy: uid,
      deactivatedUsername: getUsername(user, uid),
      deactivatedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    const reviewFields = ["ocIqReview", "ocRecognition", "ocSatClassification"]
      .filter(field => current.get(`${field}.uploadId`) === uploadId);
    if (reviewFields.length) {
      tx.update(solicitudRef, Object.fromEntries(reviewFields.map(field => [field, FieldValue.delete()])));
    }
  });

    await logActivity({
    event: "DOCUMENTO_SOLICITUD_DESACTIVADO",
    rootId,
    adminId: upload.adminId || rootId,
    actorUid: uid,
    actorUsername: getUsername(user, uid),
    actorRole: getRole(user),
    entityType: "solicitudes",
    entityId: solicitudId,
    referenceId: solicitudId,
    referenceFolio: upload.solicitudFolio || solicitudId,
    referenceType: "solicitudDocument",
    description: `Documento ${upload.documentTypeLabel || upload.documentType || "OTRO"} desactivado en solicitud ${upload.solicitudFolio || solicitudId}.`,
    createdBy: uid,
    extra: {
      source: "docs",
      clientId: upload.clienteId || upload.clientId || null,
      clienteId: upload.clienteId || upload.clientId || null,
      clientName: upload.clienteNombre || upload.clientName || null,
      clienteNombre: upload.clienteNombre || upload.clientName || null,
      companyId: upload.companyId || null,
      empresaNombre: upload.empresaNombre || upload.companyName || null,
      documentType: upload.documentType || null,
      documentTypeLabel: upload.documentTypeLabel || null,
      uploadId,
    },
  });

  await linkSolicitudToMaterialityOperationCore({
    auth: request.auth,
    data: { solicitudId },
  }).catch(async (error) => {
    await db.collection("solicitudes").doc(solicitudId).set(
      {
        materialitySyncStatus: "ERROR",
        materialitySyncLastError: String(error?.message || error || "No se pudo actualizar Materialidad."),
        materialitySyncUpdatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  });

  return {
    ok: true,
    uploadId,
    status: "INACTIVE",
  };
}
