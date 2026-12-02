import type { CompanyCatalogEntry } from "./companyCatalog";

const normalized = (value: unknown) => typeof value === "string"
  ? value.trim().normalize("NFC").replace(/\s+/g, " ").toUpperCase()
  : "";

const ARTICLES_AND_CONNECTORS = new Set([
  "A", "AL", "CON", "DE", "DEL", "E", "EL", "EN", "LA", "LAS", "LOS", "O", "PARA", "POR", "UN", "UNA", "Y",
]);

function descriptionTerms(value: unknown) {
  return normalized(value).normalize("NFD").replace(/\p{M}/gu, "").match(/[A-Z0-9]+/g)
    ?.filter(term => !ARTICLES_AND_CONNECTORS.has(term)) || [];
}

function catalogEvidence(description: string, entries: CompanyCatalogEntry[]) {
  const terms = descriptionTerms(description);
  const matches = entries.flatMap(entry => {
    if (!entry) return [];
    const coverage = new Set<number>();
    let applicable = false;
    for (const value of [entry.commercialDescription, entry.satDescription, ...(entry.ocDescriptionTerms || [])]) {
      const phrase = descriptionTerms(value);
      if (!phrase.length) continue;
      for (let start = 0; start <= terms.length - phrase.length; start++) {
        if (!phrase.every((term, offset) => term === terms[start + offset])) continue;
        // Short aliases can describe materials. A material alone cannot identify the work.
        if (phrase.length > 1 || [entry.commercialDescription, entry.satDescription].includes(value)) applicable = true;
        phrase.forEach((_, offset) => coverage.add(start + offset));
      }
    }
    return coverage.size ? [{ entry, coverage, applicable }] : [];
  });
  return { terms, matches };
}

function satClass(productCode: string) {
  // Division and group rows also end in zeroes. Only a concrete six-digit
  // class is a candidate for automatic assignment.
  return /^\d{8}$/.test(productCode) && productCode.slice(4, 6) !== "00"
    ? `${productCode.slice(0, 6)}00`
    : "";
}

function hasUnidentifiedAdditionalWork(description: string, coverage: Set<number>) {
  let start = 0;
  // Unrecognized details within the work can use its family's general concept.
  // An additional clause must have evidence of its own in that same family.
  const clauses = description.split(/(\b(?:Y|E|O|MAS|MÁS|INCLUYE|ADEMÁS DE)\b|[;\n]+)/iu);
  return clauses.some((clause, index) => {
    const size = descriptionTerms(clause).length;
    if (index % 2 === 1) {
      start += size;
      return false;
    }
    let covered = 0;
    for (let offset = 0; offset < size; offset++) {
      if (coverage.has(start + offset)) covered++;
    }
    start += size;
    return size > 0 && clauses.length > 1 && (index === 0 ? covered === 0 : covered < size);
  });
}

function generalCatalogEntry(description: string, entries: CompanyCatalogEntry[]) {
  const { terms, matches } = catalogEvidence(description, entries);
  const applicableWork = matches.filter(match => match.applicable);
  const classes = new Set(applicableWork.map(match => satClass(match.entry.productCode)));
  if (classes.size === 1 && applicableWork.every(match => match.entry.status === "AUTORIZADO")) {
    const [classCode] = classes;
    if (classCode) {
      const candidates = entries.filter(entry => entry?.productCode === classCode && entry.status === "AUTORIZADO");
      const type = applicableWork[0].entry.type;
      const classMatches = matches.filter(match => match.entry.status === "AUTORIZADO" &&
        satClass(match.entry.productCode) === classCode && match.entry.type === type);
      const coverage = new Set(classMatches.flatMap(match => [...match.coverage]));
      if (type && candidates.length === 1 && candidates[0].type === type &&
          applicableWork.every(match => match.entry.type === type) && coverage.size === terms.length) {
        return { entry: candidates[0], method: "GENERAL_SAT_CLASS" as const };
      }
    }
  }

  const families = new Map<string, { coverage: Set<number>; applicable: boolean; restricted: boolean }>();
  const generals = new Map<string, CompanyCatalogEntry[]>();
  const familyKey = (entry: CompanyCatalogEntry) => JSON.stringify([normalized(entry.family).normalize("NFD").replace(/\p{M}/gu, ""), entry.type]);
  for (const entry of entries) {
    if (!entry?.family || !entry.type || entry.ocGeneralFallback !== true) continue;
    const key = familyKey(entry);
    const candidates = generals.get(key) || [];
    candidates.push(entry);
    generals.set(key, candidates);
  }
  for (const match of matches) {
    const { entry } = match;
    if (!entry.family || !entry.type) {
      if (match.applicable) return undefined;
      continue;
    }
    const family = familyKey(entry);
    const evidence = families.get(family) || { coverage: new Set<number>(), applicable: false, restricted: false };
    if (match.applicable) {
      evidence.applicable = true;
      if (entry.status !== "AUTORIZADO") evidence.restricted = true;
    }
    if (entry.status === "AUTORIZADO") match.coverage.forEach(position => evidence.coverage.add(position));
    families.set(family, evidence);
  }

  const applicable = [...families.entries()].filter(([, evidence]) => evidence.applicable);
  if (applicable.length !== 1) return undefined;
  const [family, evidence] = applicable[0];
  if (evidence.restricted) return undefined;
  if (evidence.coverage.size !== terms.length &&
      (terms.some(term => term === "SIN" || term === "NO") || hasUnidentifiedAdditionalWork(description, evidence.coverage))) {
    return undefined;
  }
  const general = generals.get(family);
  return general?.length === 1 && general[0].status === "AUTORIZADO"
    ? { entry: general[0], method: "GENERAL_CATALOG_FAMILY" as const }
    : undefined;
}

export type OcSatLine = { productCode: string; unit: string; description: string };

export function matchOcSatLine(line: OcSatLine, entries: CompanyCatalogEntry[]) {
  const productCode = line.productCode.trim();
  const description = normalized(line.description);
  const unit = normalized(line.unit);
  if (productCode && !/^\d{8}$/.test(productCode)) {
    return { reason: "OC_SAT_PRODUCT_CODE_INVALID" } as const;
  }
  if (!productCode && !description) return { reason: "OC_SAT_DESCRIPTION_MISSING" } as const;
  const described = description ? entries.filter(entry => entry &&
    [entry.commercialDescription, entry.satDescription].some(value => normalized(value) === description)) : [];
  const candidates = productCode ? entries.filter(entry => entry?.productCode === productCode) : described;
  const exact = candidates.length === 1 ? candidates[0] : undefined;
  const isGeneralCode = productCode && (exact?.ocGeneralFallback === true || satClass(productCode) === productCode);
  const general = description && ((!productCode && (!exact || exact.status === "AUTORIZADO")) || isGeneralCode)
    ? generalCatalogEntry(line.description, entries) : undefined;
  if (productCode && described.length && !described.some(entry => entry.productCode === productCode) &&
    general?.entry.productCode !== productCode) {
    return { reason: "OC_SAT_CODE_DESCRIPTION_CONFLICT" } as const;
  }
  const entry = (!productCode && general ? general.entry : exact);
  if (!entry) return { reason: candidates.length ? "OC_SAT_MATCH_AMBIGUOUS" : "OC_SAT_MATCH_NOT_FOUND" } as const;
  if (entry.status !== "AUTORIZADO") return { reason: "OC_SAT_MATCH_NOT_AUTHORIZED" } as const;
  if (unit && unit !== normalized(entry.unitCode) && unit !== normalized(entry.unit)) {
    return { reason: "OC_SAT_UNIT_CONFLICT" } as const;
  }
  if (!productCode && general) return general;
  if (productCode && general && entry === general.entry &&
      (general.method === "GENERAL_SAT_CLASS" || !described.includes(entry))) {
    return { entry, method: "EXPLICIT_CODE", generalConcept: true } as const;
  }
  return { entry, method: productCode ? "EXPLICIT_CODE" : "EXACT_CATALOG_DESCRIPTION" } as const;
}

export type OcSatSelection = "EXACTA" | "MEJOR_COINCIDENCIA" | "GENERAL_FALLBACK";

const trailingZeros = (code: string) => /0*$/.exec(code)?.[0].length ?? 0;

function usableEntries(entries: CompanyCatalogEntry[]) {
  return entries.filter(entry => entry?.status === "AUTORIZADO" && /^\d{8}$/.test(entry.productCode) &&
    /^[A-Z0-9]{2,3}$/.test(normalized(entry.unitCode)));
}

function overlap(terms: string[], entry: CompanyCatalogEntry) {
  const own = new Set([entry.commercialDescription, entry.satDescription, ...(entry.ocDescriptionTerms || [])].flatMap(descriptionTerms));
  const wanted = new Set(terms);
  let shared = 0;
  for (const term of wanted) if (own.has(term)) shared++;
  return wanted.size ? shared / wanted.size : 0;
}

/**
 * Owner rule: a line never stays without a key. After the exact and family matches fail, take the
 * catalog key that best matches the description; when none matches well, take the most general
 * authorized key of the right type (product or service). Returns undefined only when the catalog
 * has no general key at all, so the caller can report it without stopping anything.
 */
export function selectOcSatFallback(line: OcSatLine, entries: CompanyCatalogEntry[]):
  { entry: CompanyCatalogEntry; selection: "MEJOR_COINCIDENCIA" | "GENERAL_FALLBACK"; method: "BEST_MATCH" | "GENERAL_FALLBACK" } | undefined {
  const usable = usableEntries(entries);
  const terms = descriptionTerms(line.description);
  const scored = usable.map(entry => ({ entry, score: terms.length ? overlap(terms, entry) : 0 }))
    .filter(candidate => candidate.score > 0).sort((a, b) => b.score - a.score);
  const top = scored[0];
  if (top && top.score >= 0.5 && !scored.some(other => other !== top && other.score === top.score && other.entry.productCode !== top.entry.productCode)) {
    return { entry: top.entry, selection: "MEJOR_COINCIDENCIA", method: "BEST_MATCH" };
  }

  const unit = normalized(line.unit);
  const counts = usable.reduce((acc, entry) => acc.set(entry.type, (acc.get(entry.type) || 0) + 1), new Map<string, number>());
  const type = top?.entry.type ||
    (unit === "E48" || unit === "ACT" ? "SERVICIO" : ["H87", "KGM", "LTR", "MTR", "XBX", "XPK"].includes(unit) ? "PRODUCTO" : "") ||
    [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
  const ofType = usable.filter(entry => entry.type === type);
  const pool = ofType.some(entry => entry.ocGeneralFallback === true)
    ? ofType.filter(entry => entry.ocGeneralFallback === true)
    : ofType.filter(entry => trailingZeros(entry.productCode) >= 2);
  const general = [...pool].sort((a, b) => trailingZeros(b.productCode) - trailingZeros(a.productCode) ||
    overlap(terms, b) - overlap(terms, a))[0];
  return general ? { entry: general, selection: "GENERAL_FALLBACK", method: "GENERAL_FALLBACK" } : undefined;
}

export function ocSatSelectionFromMethod(method: string): OcSatSelection {
  return method === "GENERAL_CATALOG_FAMILY" || method === "GENERAL_SAT_CLASS" ? "MEJOR_COINCIDENCIA" : "EXACTA";
}

/** The most general pair covers a mixed OC with a single CFDI concept. */
export function mostGeneralOcSatPair<T extends { productCode?: string; unitCode?: string }>(lines: T[]) {
  const coded = lines.filter(line => line.productCode && line.unitCode);
  return [...coded].sort((a, b) => trailingZeros(b.productCode!) - trailingZeros(a.productCode!))[0];
}
