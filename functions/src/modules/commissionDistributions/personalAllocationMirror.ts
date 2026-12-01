import { createHash } from "node:crypto";

const text = (value: unknown) => String(value ?? "").trim();
/** Pure identity; importing this must never initialize the IQ API or callables. */
export function personalCommissionIqLinkId(rootId: string, clientId: string, ownerUid: string, accountId: string) {
  return createHash("sha256").update(JSON.stringify([rootId, clientId, ownerUid, accountId])).digest("hex");
}
export function personalCommissionIqEvidence(input: {
  rootId: string; despachoId: string; profileId: string; clientIqId: string;
  beneficiaryId: string; accountId: string; last4: string; operationTypeKey: string;
}) {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

/** A commission pays the user's own beneficiary of that client: an internal account (or one prepared before 2026-12-01). */
export function isPersonalCommissionMethod(method: Record<string, any> | null | undefined): boolean {
  return method?.internalAccount === true || method?.sourceType === "PERSONAL_COMMISSION";
}

/** Fields the canonical withdrawal and IQ executor require, written onto that beneficiary once IQ matched the full number. */
export function personalCommissionVerification(input: {
  rootId: string; clientId: string; ownerUid: string; accountId: string;
  account: Record<string, any>; verifiedLink: Record<string, any>;
}) {
  const { rootId, clientId, ownerUid, accountId, account, verifiedLink: link } = input;
  if (account.rootId !== rootId || account.ownerUid !== ownerUid || account.active !== true ||
      link.rootId !== rootId || link.clientId !== clientId || link.ownerUid !== ownerUid ||
      link.accountId !== accountId || link.accountFingerprint !== account.instrumentFingerprint ||
      link.last4 !== account.last4 || link.iqLinkStatus !== "VERIFIED" ||
      !text(link.iqPartnerId) || !text(link.iqBeneficiaryId) || !text(link.iqAccountId) ||
      !text(link.iqClientId) || !text(link.iqCredentialProfileId) || !text(link.despachoId)) {
    throw new Error("PERSONAL_COMMISSION_IQ_NOT_VERIFIED");
  }
  const last4 = text(account.last4);
  const operationTypeKey = account.instrumentType === "CLABE" ? "TRANSFERENCIA" : account.instrumentType === "CARD" ? "TDC" : null;
  if (!operationTypeKey || !/^\d{4}$/.test(last4)) throw new Error("PERSONAL_COMMISSION_INVALID_ACCOUNT");
  const iqEvidenceFingerprint = personalCommissionIqEvidence({
    rootId, despachoId: text(link.despachoId), profileId: text(link.iqCredentialProfileId),
    clientIqId: text(link.iqClientId), beneficiaryId: text(link.iqBeneficiaryId),
    accountId: text(link.iqAccountId), last4, operationTypeKey,
  });
  const fields = {
    ownerUid, commissionOwnerUid: ownerUid,
    personalCommissionAccountId: accountId, personalAccountFingerprint: text(account.instrumentFingerprint),
    iqLinkStatus: "VERIFIED",
    iqPartnerId: text(link.iqPartnerId), iqClientId: text(link.iqClientId),
    iqBeneficiaryId: text(link.iqBeneficiaryId), iqAccountId: text(link.iqAccountId),
    iqCredentialProfileId: text(link.iqCredentialProfileId), iqDespachoId: text(link.despachoId),
    iqInstrumentType: operationTypeKey, iqInstrumentLast4: last4,
    iqEvidenceFingerprint, iqVerifiedAt: link.verifiedAt,
  };
  return { fields, iqEvidenceFingerprint };
}
