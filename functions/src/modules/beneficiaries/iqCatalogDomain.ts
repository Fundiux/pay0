import { createHash } from "crypto";

// RR and BETELL 1 are two logins over the same IQ data, and PAY0 is ELIUT's list:
// a link belongs to the IQ catalog, not to the login that found it.
const CATALOG_BY_ALIAS: Record<string, string> = { "RR": "iq-group-rr", "BETELL 1": "iq-group-rr", "PAY0": "iq-group-pay0" };

const clean = (value: unknown) => String(value ?? "").trim();
const digits = (value: unknown) => clean(value).replace(/\D/g, "");
export const normalizeIqName = (value: unknown) => clean(value).normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/\s+/g, " ");

export function iqCatalogForAlias(alias: unknown): string | null {
  return CATALOG_BY_ALIAS[clean(alias).toUpperCase()] ?? null;
}

// The login that writes new beneficiaries in each catalog (owner decision 2026-11-22): ELIUT's list with the
// PAY0 profile, the RR/BETELL 1 list with the RR profile. Reads may use any login of the catalog.
const CREATE_ALIAS_BY_CATALOG: Record<string, string> = { "iq-group-pay0": "PAY0", "iq-group-rr": "RR" };
export const iqCreateAliasForCatalog = (catalog: unknown): string | null => CREATE_ALIAS_BY_CATALOG[clean(catalog)] ?? null;

export const iqAccountKey = (accountDigits: string) => createHash("sha256").update(accountDigits).digest("hex").slice(0, 32);

export function iqAccountIdentity(account: Record<string, unknown>): { key: string; last4: string } | null {
  const value = digits(account.clabe) || digits(account.card_number) || digits(account.number);
  return value ? { key: iqAccountKey(value), last4: value.slice(-4) } : null;
}

export function methodAccountRef(method: Record<string, unknown>): { key: string; last4: string } | null {
  const value = digits(method.clabe) || digits(method.cardNumber);
  return value.length >= 15 ? { key: iqAccountKey(value), last4: value.slice(-4) } : null;
}

// A link is only valid for the account it was made with: any consumer must check
// this before using iqAccountId, because a method can change its CLABE or card.
export function iqLinkMatchesMethod(link: Record<string, unknown> | null | undefined, method: Record<string, unknown>): boolean {
  const account = methodAccountRef(method);
  return !!account && link?.status === "LINKED" && link.key === account.key;
}

export type IqCatalogRow = { beneficiaryId: number; accountId: number; beneficiaryName: string; conciliationStatus: string; partnerId?: number };

// The same CLABE under another IQ associate is another record: it is neither a link nor a reason to review.
export function rowsOfPartner<T extends { partnerId?: unknown }>(rows: T[], partnerId: unknown): T[] {
  const wanted = Number(partnerId);
  return Number.isFinite(wanted) && wanted > 0 ? rows.filter(row => Number(row.partnerId) === wanted) : [];
}
export type IqLinkDecision =
  | { status: "LINKED"; iqBeneficiaryId: number; iqAccountId: number; iqBeneficiaryName: string; nameDiffers: boolean }
  | { status: "REVIEW_REQUIRED"; candidates: number[] }
  | { status: "NOT_CONCILIATED" | "NOT_FOUND" | "CANCELLED_IN_IQ" };

// The same account under several beneficiaries goes to a person unless the name settles it. When two or more of them carry
// PAY0's name (case and accents aside) under one associate, they are IQ duplicates: the newest one is used (owner, 2026-11-28).
export function resolveIqLink(beneficiaryName: unknown, rows: IqCatalogRow[]): IqLinkDecision {
  const active = rows.filter(row => normalizeIqName(row.conciliationStatus) === "CONCILIADO");
  // Owner 2026-12-01: an account IQ lists only as cancelled is final. It is not created again, not linked and not sent to review.
  if (!active.length && rows.length && rows.every(row => normalizeIqName(row.conciliationStatus) === "CANCELADO")) return { status: "CANCELLED_IN_IQ" };
  if (!active.length) return { status: rows.some(row => normalizeIqName(row.conciliationStatus) !== "CANCELADO" && normalizeIqName(row.conciliationStatus) !== "RECHAZADO") ? "NOT_CONCILIATED" : "NOT_FOUND" };
  const wanted = normalizeIqName(beneficiaryName);
  const sameName = active.filter(row => normalizeIqName(row.beneficiaryName) === wanted);
  const pool = sameName.length ? sameName : active;
  const beneficiaries = [...new Set(pool.map(row => row.beneficiaryId))].sort((a, b) => a - b);
  const sameNameDuplicates = beneficiaries.length > 1 && sameName.length > 0 && new Set(sameName.map(row => Number(row.partnerId || 0))).size === 1;
  if (beneficiaries.length > 1 && !sameNameDuplicates) return { status: "REVIEW_REQUIRED", candidates: beneficiaries };
  // Newest duplicate: IQ account ids grow with time. Several accounts of one beneficiary keep the first, as before.
  const row = [...pool].sort((a, b) => sameNameDuplicates ? b.accountId - a.accountId : a.accountId - b.accountId)[0];
  return { status: "LINKED", iqBeneficiaryId: row.beneficiaryId, iqAccountId: row.accountId, iqBeneficiaryName: row.beneficiaryName, nameDiffers: !sameName.length };
}
