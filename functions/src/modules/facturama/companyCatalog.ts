import { createHash } from "node:crypto";
import { getStorage } from "firebase-admin/storage";
import { FieldValue } from "firebase-admin/firestore";
import { openBoundedWorkbook, createWorkbookStructureBudget, WorkbookLimitError } from "../../utils/boundedZip";
import { HttpsError } from "firebase-functions/v2/https";
import { logActivity } from "../../utils/logActivity";
import { assertAuthorized, getUserRole } from "../../utils/authGuard";
import { db, getActivityAdminId, getMyUser, requireAuth } from "../sharedCallables/helpers";
import { lookupGlobalSatConcept } from "./satGlobalCatalog";
import { getCanonicalCatalogAttestation } from "./canonicalCatalogAttestations";
import { canonicalSatPairExists, canonicalSatSnapshotSourceSha256 } from "./canonicalSatKeys";
import { assertPay0Issuer } from "./issuerGuard";
import { matchOcSatLine, mostGeneralOcSatPair, ocSatSelectionFromMethod, selectOcSatFallback, type OcSatLine, type OcSatSelection } from "./ocSatClassification";

const REQUIRED_HEADERS = [
  "CLAVE_SAT",
  "DESCRIPCION_SAT",
  "TIPO",
  "CLAVE_UNIDAD_SUGERIDA",
  "UNIDAD_SUGERIDA",
  "CONCEPTO_COMERCIAL_SUGERIDO",
  "FAMILIA",
  "ACTIVIDAD_CSF_RESPALDO",
  "OBJETO_SOCIAL_RESPALDO",
  "RETENCION_OBLIGATORIA_POR_NATURALEZA",
  "ESTATUS",
] as const;

const ALLOWED_STATUS = new Set(["AUTORIZADO", "CONDICIONADO", "REVISIÓN"]);
const ACTIVE_STATUS = "ACTIVE";
const MAX_CATALOG_BYTES = 1024 * 1024;
const MAX_CATALOG_ROWS = 500;

export type CompanyCatalogEntry = {
  productCode: string;
  satDescription: string;
  type: "PRODUCTO" | "SERVICIO";
  unitCode: string;
  unit: string;
  commercialDescription: string;
  family: string;
  csfSupport: string;
  corporatePurposeSupport: string;
  retentionRequired: "SI" | "NO";
  status: "AUTORIZADO" | "CONDICIONADO" | "REVISIÓN";
  notes: string;
  ocGeneralFallback?: true;
  ocDescriptionTerms?: string[];
};

function text(value: unknown, max = 1000): string {
  return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max);
}

function normalizedHeader(value: unknown): string {
  return text(value, 120).toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function catalogStoragePath(input: { rootId: string; companyId: string; version: string; hash: string; originalName: string }) {
  const safeVersion = text(input.version, 80).replace(/[^a-zA-Z0-9._-]/g, "_") || "unversioned";
  const safeName = text(input.originalName, 160).replace(/[^a-zA-Z0-9._-]/g, "_") || "catalogo.xlsx";
  return `roots/${input.rootId}/companies/${input.companyId}/invoice-catalogs/${safeVersion}/${input.hash}-${safeName}`;
}

function decodeXml(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function xmlText(value: string): string {
  return decodeXml(value.replace(/<[^>]+>/g, ""));
}

function columnNumber(reference: string): number {
  let result = 0;
  for (const char of reference.replace(/\d/g, "")) result = result * 26 + char.charCodeAt(0) - 64;
  return result;
}

function readCellValue(cellXml: string, sharedStrings: string[]): string {
  const type = /\bt="([^"]+)"/.exec(cellXml)?.[1] || "";
  if (type === "s") {
    const index = Number(/<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/.exec(cellXml)?.[1] || -1);
    return Number.isInteger(index) ? sharedStrings[index] || "" : "";
  }
  if (type === "inlineStr") return xmlText(/<(?:\w+:)?is>([\s\S]*?)<\/(?:\w+:)?is>/.exec(cellXml)?.[1] || "");
  return xmlText(/<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/.exec(cellXml)?.[1] || "");
}

export async function parseCompanyInvoiceCatalogWorkbook(buffer: Buffer): Promise<CompanyCatalogEntry[]> {
  try {
    const zip = openBoundedWorkbook(buffer), budget = createWorkbookStructureBudget();
    const sharedXml = await zip.readText("xl/sharedStrings.xml");
    const sharedStrings: string[] = [];
    for (const match of sharedXml.matchAll(/<(?:\w+:)?si(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?si>/g)) { budget.sharedString(); sharedStrings.push(xmlText(match[1])); }
    const sheetNames = zip.sheetNames;
    let rows: Map<number, Map<number, string>> | null = null;
    for (const sheetName of sheetNames) {
      const xml = await zip.readText(sheetName);
      const candidate = new Map<number, Map<number, string>>();
      for (const rowMatch of xml.matchAll(/<(?:\w+:)?row\b[^>]*\br="(\d+)"[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g)) {
        budget.row();
        const cells = new Map<number, string>();
        for (const cellMatch of rowMatch[2].matchAll(/<(?:\w+:)?c\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?c>/g)) {
          const reference = /\br="([A-Z]+\d+)"/.exec(cellMatch[1])?.[1] || "";
          budget.cell(reference);
          if (reference) cells.set(columnNumber(reference), readCellValue(`${cellMatch[1]}>${cellMatch[2]}`, sharedStrings));
        }
        candidate.set(Number(rowMatch[1]), cells);
      }
      if (normalizedHeader(candidate.get(4)?.get(1)) === "CLAVE_SAT") { rows = candidate; break; }
    }
    if (!rows) throw new HttpsError("invalid-argument", "El Excel no contiene una hoja de catálogo con CLAVE_SAT en la fila 4.");

    const headerRow = 4;
    const headerToColumn = new Map<string, number>();
    rows.get(headerRow)?.forEach((cell, col) => {
      const header = normalizedHeader(cell);
      if (header) headerToColumn.set(header, col);
    });
    const missingHeaders = REQUIRED_HEADERS.filter((header) => !headerToColumn.has(header));
    if (missingHeaders.length) {
      throw new HttpsError("invalid-argument", `El Excel no cumple el contrato canónico. Faltan: ${missingHeaders.join(", ")}.`);
    }

    const value = (row: Map<number, string>, header: string, max?: number) => text(row.get(headerToColumn.get(header) || 0), max);
    const entries: CompanyCatalogEntry[] = [];
    const seen = new Set<string>();
    const generalConcepts = new Set<string>();
    const rowNumbers = [...rows.keys()].filter((rowNumber) => rowNumber > headerRow).sort((a, b) => a - b);
    for (const rowNumber of rowNumbers) {
      const row = rows.get(rowNumber) || new Map<number, string>();
      const productCode = value(row, "CLAVE_SAT", 8);
      if (!productCode) continue;
      if (!/^\d{8}$/.test(productCode)) throw new HttpsError("invalid-argument", `Fila ${rowNumber}: CLAVE_SAT debe tener ocho dígitos.`);
      if (seen.has(productCode)) throw new HttpsError("invalid-argument", `Fila ${rowNumber}: CLAVE_SAT duplicada (${productCode}).`);
      seen.add(productCode);

      const status = value(row, "ESTATUS", 20).toUpperCase() as CompanyCatalogEntry["status"];
      const type = value(row, "TIPO", 20).toUpperCase() as CompanyCatalogEntry["type"];
      const unitCode = value(row, "CLAVE_UNIDAD_SUGERIDA", 3).toUpperCase();
      const retention = value(row, "RETENCION_OBLIGATORIA_POR_NATURALEZA", 3).toUpperCase();
      if (!ALLOWED_STATUS.has(status)) throw new HttpsError("invalid-argument", `Fila ${rowNumber}: ESTATUS inválido.`);
      if (type !== "PRODUCTO" && type !== "SERVICIO") throw new HttpsError("invalid-argument", `Fila ${rowNumber}: TIPO debe ser PRODUCTO o SERVICIO.`);
      if (!/^[A-Z0-9]{2,3}$/.test(unitCode)) throw new HttpsError("invalid-argument", `Fila ${rowNumber}: CLAVE_UNIDAD_SUGERIDA inválida.`);
      if (retention !== "SI" && retention !== "NO") throw new HttpsError("invalid-argument", `Fila ${rowNumber}: RETENCION_OBLIGATORIA_POR_NATURALEZA debe ser SI o NO.`);

      const generalFlag = normalizedHeader(value(row, "CONCEPTO_GENERAL_OC"));
      if (generalFlag && generalFlag !== "SI" && generalFlag !== "NO") {
        throw new HttpsError("invalid-argument", `Fila ${rowNumber}: CONCEPTO_GENERAL_OC debe ser Sí o No.`);
      }
      const terms = value(row, "TERMINOS_OC", 1201).split("|").map(term => term.trim()).filter(Boolean);
      if (terms.length > 10 || terms.some(term => term.length > 120)) {
        throw new HttpsError("invalid-argument", `Fila ${rowNumber}: TERMINOS_OC admite hasta diez términos de máximo 120 caracteres, separados por |.`);
      }
      const family = value(row, "FAMILIA", 160);
      if (generalFlag === "SI") {
        const key = JSON.stringify([normalizedHeader(family), type]);
        if (!family || status !== "AUTORIZADO" || generalConcepts.has(key)) {
          throw new HttpsError("invalid-argument", `Fila ${rowNumber}: el concepto general para OC debe estar autorizado y ser único en su familia y tipo.`);
        }
        generalConcepts.add(key);
      }

      const entry: CompanyCatalogEntry = {
        productCode,
        satDescription: value(row, "DESCRIPCION_SAT", 500),
        type,
        unitCode,
        unit: value(row, "UNIDAD_SUGERIDA", 100),
        commercialDescription: value(row, "CONCEPTO_COMERCIAL_SUGERIDO", 1000),
        family,
        csfSupport: value(row, "ACTIVIDAD_CSF_RESPALDO", 1000),
        corporatePurposeSupport: value(row, "OBJETO_SOCIAL_RESPALDO", 1000),
        retentionRequired: retention,
        status,
        notes: value(row, "OBSERVACIONES", 1500),
        ...(generalFlag === "SI" ? { ocGeneralFallback: true as const } : {}),
        ...(terms.length ? { ocDescriptionTerms: terms } : {}),
      };
      if (!entry.satDescription || !entry.unit || !entry.commercialDescription) {
        throw new HttpsError("invalid-argument", `Fila ${rowNumber}: faltan campos descriptivos obligatorios.`);
      }
      entries.push(entry);
    }
    if (!entries.length) throw new HttpsError("invalid-argument", "El catálogo no contiene conceptos.");
    if (entries.length > MAX_CATALOG_ROWS) throw new HttpsError("invalid-argument", "El catálogo excede el límite de conceptos.");
    return entries;
  } catch (error) {
    if (error instanceof WorkbookLimitError) throw new HttpsError("invalid-argument", "El Excel es invalido o excede los limites de procesamiento.");
    throw error;
  }
}

function decodeBase64(value: unknown): Buffer {
  // Bound the encoded string before regex normalization and Buffer allocation.
  if (typeof value !== "string" || value.length > 4 * Math.ceil(MAX_CATALOG_BYTES / 3) + 256) throw new HttpsError("invalid-argument", "Archivo Excel invalido o mayor a 1 MB.");
  const raw = String(value || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!raw || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) throw new HttpsError("invalid-argument", "Archivo Excel inválido.");
  const buffer = Buffer.from(raw, "base64");
  if (!buffer.length || buffer.length > MAX_CATALOG_BYTES) throw new HttpsError("invalid-argument", "El Excel debe pesar entre 1 byte y 1 MB.");
  return buffer;
}

async function getOwnCompanyOrThrow(companyId: string, rootId: string) {
  const issuer = await assertPay0Issuer({ db, rootId, companyId, requireCsd: false });
  return { company: issuer.company };
}

export async function importCompanyInvoiceCatalogCore(request: any) {
  const uid = requireAuth(request);
  const user = await getMyUser(uid);
  assertAuthorized(request.auth, user, { allowedRoles: ["superadmin"] });
  const rootId = text(user?.rootId || uid, 128);
  const companyId = text(request.data?.companyId, 128);
  const version = text(request.data?.version, 80);
  const originalName = text(request.data?.originalName, 160);
  if (!companyId || !version || !originalName) throw new HttpsError("invalid-argument", "companyId, version y originalName son obligatorios.");

  const buffer = decodeBase64(request.data?.workbookBase64);
  const actualSha256 = sha256(buffer);
  const reportedSha256 = text(request.data?.sha256, 64).toLowerCase();
  if (reportedSha256 && reportedSha256 !== actualSha256) throw new HttpsError("invalid-argument", "El hash informado no coincide con el archivo.");
  const [entries, companyResult] = await Promise.all([parseCompanyInvoiceCatalogWorkbook(buffer), getOwnCompanyOrThrow(companyId, rootId)]);
  // Every automatically usable entry must exist in the pinned SAT snapshot or
  // in the active global SAT import. This works for future company workbooks
  // without adding each workbook hash to application code.
  for (const entry of entries) {
    if (entry.status !== "AUTORIZADO" || canonicalSatPairExists(entry.productCode, entry.unitCode)) continue;
    const global = await lookupGlobalSatConcept(entry.productCode, entry.unitCode);
    if (!global.product || !global.unit) {
      throw new HttpsError("invalid-argument", `Clave SAT ${entry.productCode} o unidad ${entry.unitCode} no consta en la referencia SAT activa.`);
    }
  }
  const catalogRef = db.doc(`companyInvoiceCatalogs/${companyId}`);
  const existingSnap = await catalogRef.get();
  const existing: any = existingSnap.exists ? existingSnap.data() || {} : {};
  if (existingSnap.exists && text(existing.rootId, 128) !== rootId) throw new HttpsError("permission-denied", "Catálogo fuera de tu alcance.");
  if (existingSnap.exists && text(existing.sourceSha256, 64) === actualSha256) {
    const canonicalAttestation = getCanonicalCatalogAttestation(existing.companyRfc || companyResult.company.rfc, actualSha256);
    const validatedBySnapshot = entries.filter((entry) => entry.status === "AUTORIZADO")
      .every((entry) => canonicalSatPairExists(entry.productCode, entry.unitCode));
    const satGlobalValidationStatus = canonicalAttestation || validatedBySnapshot
      ? "VERIFIED_CANONICAL_SAT_SNAPSHOT"
      : "VERIFIED_GLOBAL_SAT_CATALOG";
    if (existing.satGlobalValidationStatus !== satGlobalValidationStatus || existing.version !== version || existing.originalName !== originalName) {
      await catalogRef.update({
        version,
        originalName,
        satGlobalValidationStatus,
        canonicalSatAttestation: satGlobalValidationStatus === "VERIFIED_CANONICAL_SAT_SNAPSHOT" ? {
          satSourceSha256: canonicalSatSnapshotSourceSha256(),
          sourceLabel: canonicalAttestation?.sourceLabel || "PAY0_CFDI_40_PINNED_SAT_SNAPSHOT",
          verificationMode: "CANONICAL_SAT_KEYS_VALIDATED_ON_IMPORT",
        } : null,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    return { ok: true, reused: true, companyId, version, entryCount: Number(existing.entryCount || 0), sourceSha256: actualSha256, satGlobalValidationStatus };
  }

  const importId = `${companyId}__${actualSha256}`;
  const importRef = db.doc(`companyInvoiceCatalogImports/${importId}`);
  const storagePath = catalogStoragePath({ rootId, companyId, version, hash: actualSha256, originalName });
  const bucket = getStorage().bucket();
  const file = bucket.file(storagePath);
  const [fileExists] = await file.exists();
  if (!fileExists) {
    await file.save(buffer, {
      resumable: false,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      metadata: { metadata: { rootId, companyId, version, sha256: actualSha256, kind: "COMPANY_INVOICE_CATALOG" } },
    });
  }

  const counts = entries.reduce((acc: Record<string, number>, entry) => {
    acc[entry.status] = Number(acc[entry.status] || 0) + 1;
    return acc;
  }, {});
  const issuerRfc = text(companyResult.company.rfc, 13).toUpperCase();
  const canonicalAttestation = getCanonicalCatalogAttestation(issuerRfc, actualSha256);
  const satGlobalValidationStatus = canonicalAttestation || entries
    .filter((entry) => entry.status === "AUTORIZADO")
    .every((entry) => canonicalSatPairExists(entry.productCode, entry.unitCode))
    ? "VERIFIED_CANONICAL_SAT_SNAPSHOT"
    : "VERIFIED_GLOBAL_SAT_CATALOG";
  const now = FieldValue.serverTimestamp();
  await db.runTransaction(async (tx) => {
    const current = await tx.get(catalogRef);
    if (current.exists && text((current.data() || {}).rootId, 128) !== rootId) throw new HttpsError("permission-denied", "Catálogo fuera de tu alcance.");
    tx.set(importRef, {
      rootId, companyId, companyRfc: issuerRfc, version, originalName, storagePath,
      sourceSha256: actualSha256, integrityHashAlgorithm: "SHA-256", entryCount: entries.length, statusCounts: counts,
      status: "IMPORTED", importedBy: uid, importedAt: now, createdAt: now, updatedAt: now,
    }, { merge: true });
    tx.set(catalogRef, {
      rootId, companyId, companyRfc: text(companyResult.company.rfc, 13).toUpperCase(), version, originalName, storagePath,
      sourceSha256: actualSha256, integrityHashAlgorithm: "SHA-256", entryCount: entries.length, statusCounts: counts, entries,
      status: ACTIVE_STATUS,
      satGlobalValidationStatus,
      canonicalSatAttestation: satGlobalValidationStatus === "VERIFIED_CANONICAL_SAT_SNAPSHOT" ? {
        satSourceSha256: canonicalSatSnapshotSourceSha256(),
        sourceLabel: canonicalAttestation?.sourceLabel || "PAY0_CFDI_40_PINNED_SAT_SNAPSHOT",
        verificationMode: "CANONICAL_SAT_KEYS_VALIDATED_ON_IMPORT",
      } : null,
      automaticUseStatuses: ["AUTORIZADO"],
      importedBy: uid, importedAt: now, updatedAt: now,
    }, { merge: true });
  });

  await logActivity({
    event: "CATALOGO_FISCAL_EMPRESA_IMPORTADO", rootId, adminId: getActivityAdminId(user, uid, rootId), actorUid: uid,
    actorName: text(user?.email || uid), actorRole: String(getUserRole(user)), referenceId: companyId, referenceType: "companyInvoiceCatalog",
    description: `Catálogo fiscal ${version} importado para ${text(companyResult.company.nombre || companyId, 254)}.`,
    extra: { companyId, version, sourceSha256: actualSha256, entryCount: entries.length, statusCounts: counts, storagePath },
  });

  return { ok: true, reused: false, companyId, version, entryCount: entries.length, statusCounts: counts, sourceSha256: actualSha256, satGlobalValidationStatus };
}

export type FiscalResolution = {
  status: "VALID" | "SAT_CLASSIFICATION_REVIEW_REQUIRED" | "COMPANY_SAT_KEY_NOT_AUTHORIZED" | "SAT_UNIT_INVALID" | "PENDING_GLOBAL_SAT_CATALOG";
  entry?: CompanyCatalogEntry;
  productCode?: string;
  unitCode?: string;
  companyCatalogVersion?: string;
  companyCatalogSha256?: string;
  reason?: string;
};

/** Snapshot for OC preparation only. Does not update commercial evidence or issue a CFDI. */
export async function classifyOcCompanySatLines(input: { rootId: string; companyId: string; lines: OcSatLine[] }) {
  const { rootId, companyId, lines } = input;
  const review = (reason: string) => ({ status: "REVIEW_REQUIRED" as const, reason, lines: [] });
  if (!companyId || companyId.includes("/")) return review("OC_SAT_COMPANY_UNKNOWN");
  if (!lines.length || lines.length > MAX_CATALOG_ROWS) return review("OC_SAT_LINE_COUNT_UNSUPPORTED");
  const [companySnap, catalogSnap] = await db.getAll(db.doc(`companies/${companyId}`), db.doc(`companyInvoiceCatalogs/${companyId}`));
  const company = companySnap.data();
  const catalog = catalogSnap.data();
  if (!company || company.rootId !== rootId || company.active === false || company.isActive === false || company.isDeleted || company.deletedAt) {
    return review("OC_SAT_COMPANY_UNKNOWN");
  }
  if (!catalog || catalog.rootId !== rootId || catalog.status !== ACTIVE_STATUS || !Array.isArray(catalog.entries)) {
    return review("OC_SAT_COMPANY_CATALOG_UNAVAILABLE");
  }
  const companyRfc = String(company.rfc || "").trim().toUpperCase();
  if (!/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(companyRfc) || companyRfc !== catalog.companyRfc) {
    return review("OC_SAT_CATALOG_ISSUER_MISMATCH");
  }
  const version = text(catalog.version, 80);
  const sourceSha256 = String(catalog.sourceSha256 || "").trim();
  if (!version || !/^[a-f0-9]{64}$/.test(sourceSha256)) return review("OC_SAT_CATALOG_VERSION_UNVERIFIED");
  const attested = getCanonicalCatalogAttestation(catalog.companyRfc, sourceSha256);
  const verifiedPairs = new Map<string, ReturnType<typeof lookupGlobalSatConcept>>();
  const classifyLine = async (line: OcSatLine, index: number) => {
    const matched = matchOcSatLine(line, catalog.entries);
    // Owner rule: a line never stays without a key. See selectOcSatFallback.
    const fallback = matched.entry ? undefined : selectOcSatFallback(line, catalog.entries);
    if (!matched.entry && !fallback) {
      return { line: index + 1, reason: "OC_SAT_NO_GENERAL_KEY", detail: matched.reason };
    }
    const match = matched.entry ? matched : { entry: fallback!.entry, method: fallback!.method };
    const selection: OcSatSelection = fallback ? fallback.selection : ocSatSelectionFromMethod(match.method);
    const { productCode, unitCode } = match.entry;
    if (!/^\d{8}$/.test(productCode) || !/^[A-Z0-9]{2,3}$/.test(unitCode)) {
      return { line: index + 1, reason: "OC_SAT_PAIR_INVALID" };
    }
    if (!attested && !canonicalSatPairExists(productCode, unitCode)) {
      const key = `${productCode}/${unitCode}`;
      if (!verifiedPairs.has(key)) verifiedPairs.set(key, lookupGlobalSatConcept(productCode, unitCode));
      const global = await verifiedPairs.get(key);
      if (!global?.product || !global?.unit) {
        return { line: index + 1, reason: "OC_SAT_PAIR_NOT_VERIFIED" };
      }
    }
    return {
      line: index + 1, productCode, unitCode, method: match.method, selection,
      ...(match.entry.ocGeneralFallback === true || match.method === "GENERAL_SAT_CLASS" || ("generalConcept" in match && match.generalConcept === true)
        ? { concept: match.entry.commercialDescription } : {}),
    };
  };
  const results = [];
  for (let start = 0; start < lines.length; start += 12) {
    results.push(...await Promise.all(lines.slice(start, start + 12).map((line, index) => classifyLine(line, start + index))));
  }
  // Informational only: it never stops IQ or the CFDI draft.
  const coded = results.filter(line => "productCode" in line) as Array<{ productCode: string; unitCode: string }>;
  const pairs = new Set(coded.map(line => `${line.productCode}/${line.unitCode}`));
  const general = pairs.size > 1 ? mostGeneralOcSatPair(coded) : coded[0];
  return {
    status: results.some(line => line.reason) ? "REVIEW_REQUIRED" as const : "CLASSIFIED" as const,
    version, sourceSha256, lines: results,
    ...(general ? { invoiceConcept: { productCode: general.productCode, unitCode: general.unitCode, selection: pairs.size > 1 ? "GENERAL_FALLBACK" as const : "UNICA" as const } } : {}),
  };
}

export async function resolveCompanyInvoiceConcept(input: { rootId: string; companyId: string; productCode: string; unitCode?: string }): Promise<FiscalResolution> {
  const catalogSnap = await db.doc(`companyInvoiceCatalogs/${input.companyId}`).get();
  if (!catalogSnap.exists) return { status: "SAT_CLASSIFICATION_REVIEW_REQUIRED", reason: "COMPANY_CATALOG_NOT_IMPORTED" };
  const catalog: any = catalogSnap.data() || {};
  if (text(catalog.rootId, 128) !== input.rootId || catalog.status !== ACTIVE_STATUS) return { status: "SAT_CLASSIFICATION_REVIEW_REQUIRED", reason: "COMPANY_CATALOG_NOT_ACTIVE" };
  const productCode = text(input.productCode, 8);
  const unitCode = text(input.unitCode, 3).toUpperCase();
  if (!productCode) return { status: "SAT_CLASSIFICATION_REVIEW_REQUIRED", reason: "MISSING_EXPLICIT_SAT_CLASSIFICATION" };
  const entry = Array.isArray(catalog.entries) ? catalog.entries.find((item: any) => text(item?.productCode, 8) === productCode) as CompanyCatalogEntry | undefined : undefined;
  if (!entry || entry.status !== "AUTORIZADO") return { status: "COMPANY_SAT_KEY_NOT_AUTHORIZED", productCode, reason: entry ? `ENTRY_${entry.status}` : "PRODUCT_CODE_NOT_IN_COMPANY_CATALOG" };
  if (unitCode && unitCode !== entry.unitCode) return { status: "SAT_UNIT_INVALID", productCode, unitCode, reason: "UNIT_DOES_NOT_MATCH_COMPANY_CATALOG" };
  const snapshot = { companyCatalogVersion: text(catalog.version, 80), companyCatalogSha256: text(catalog.sourceSha256, 64) };
  const canonicalAttestation = getCanonicalCatalogAttestation(catalog.companyRfc, snapshot.companyCatalogSha256);
  // El catálogo legado conserva su atestación por hash. Las nuevas versiones
  // usan claves verificadas contra la referencia SAT incluida en PAY0.
  if (canonicalAttestation || canonicalSatPairExists(entry.productCode, entry.unitCode)) {
    return { status: "VALID", productCode, unitCode: entry.unitCode, entry, ...snapshot };
  }
  const global = await lookupGlobalSatConcept(productCode, entry.unitCode);
  if (!global.product || !global.unit) return { status: "PENDING_GLOBAL_SAT_CATALOG", productCode, unitCode: entry.unitCode, entry, reason: "GLOBAL_SAT_CATALOG_NOT_IMPORTED_OR_KEY_NOT_EFFECTIVE", ...snapshot };
  return { status: "VALID", productCode, unitCode: entry.unitCode, entry, ...snapshot };
}

export async function resolveSolicitudFiscalClassification(input: { rootId: string; companyId: string; solicitud: any }): Promise<FiscalResolution> {
  const productCode = text(input.solicitud?.satProductCode || input.solicitud?.claveProdServ || input.solicitud?.fiscalClassification?.productCode, 8);
  const unitCode = text(input.solicitud?.satUnitCode || input.solicitud?.claveUnidad || input.solicitud?.fiscalClassification?.unitCode, 3).toUpperCase();
  const classification = input.solicitud?.ocSatClassification;
  const lines = classification?.lines;
  // Facturama's draft uses one concept for the full amount. When the OC lines use different keys the draft
  // takes the most general one; it never stops the draft.
  const invoice = classification?.companyId === input.companyId &&
    classification?.uploadId === input.solicitud?.ocFiscalMetadataUploadId ? classification?.invoiceConcept : undefined;
  const mixed = Array.isArray(lines) && lines.some(line => line?.productCode && (line.productCode !== productCode || line.unitCode !== unitCode));
  if (invoice?.productCode && invoice?.unitCode && (!productCode || mixed)) {
    return resolveCompanyInvoiceConcept({ rootId: input.rootId, companyId: input.companyId, productCode: invoice.productCode, unitCode: invoice.unitCode });
  }
  return resolveCompanyInvoiceConcept({ rootId: input.rootId, companyId: input.companyId, productCode, unitCode });
}
