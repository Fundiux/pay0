// SAT c_RegimenFiscal. A three digit number that is not in the catalog (a price,
// a quantity) is not a regime.
export const SAT_FISCAL_REGIMES = new Set(
  "601 603 605 606 607 608 610 611 612 614 615 616 620 621 622 623 624 625 626 628 629 630".split(" "),
);

/** First catalog regime written as a whole number: "210.7413" and "2,601.00" are amounts. */
export function findSatFiscalRegime(value: unknown): string {
  const matches: string[] = String(value ?? "").match(/(?<![\d.,$])\d{3}(?!\d|[.,]\d)/g) || [];
  return matches.find(code => SAT_FISCAL_REGIMES.has(code)) || "";
}

/**
 * The automatic CFDI is always built in MXN with the solicitud amount, so an OC
 * in another or unclear currency must not be stamped. Returns the reason to hold.
 */
export function cfdiCurrencyHoldReason(solicitud: any): string {
  const currency = String(solicitud?.currency ?? "").trim().toUpperCase();
  const issues: unknown[] = Array.isArray(solicitud?.ocRecognition?.issues) ? solicitud.ocRecognition.issues : [];
  if ((currency && currency !== "MXN" && currency !== "MXP") || issues.includes("FOREIGN_CURRENCY")) {
    return "La Orden de Compra no está en pesos (MXN). No se timbra en automático: revisa la moneda y sube una OC corregida.";
  }
  if (issues.includes("CURRENCY_AMBIGUOUS")) {
    return "La Orden de Compra menciona más de una moneda. No se timbra en automático: revisa la moneda y sube una OC corregida.";
  }
  return "";
}
