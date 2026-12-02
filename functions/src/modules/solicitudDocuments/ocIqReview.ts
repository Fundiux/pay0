type OcReviewSignal = { uploadId?: string; status?: string };

export const OC_IQ_NO_ACTIVE_ORDER_MESSAGE = "La solicitud no tiene una orden de compra activa registrada. Vuelve a cargar la orden de compra en el mismo folio.";

/** Firestore document id of an order upload, or "" when the id is missing or unusable. */
export function orderUploadDocId(value: unknown): string {
  const id = String(value ?? "").trim();
  return id && !id.includes("/") ? id : "";
}

export const OC_IQ_REVIEW_MESSAGE = "Orden de compra en revisión. Corrige y vuelve a cargar el Excel en el mismo folio.";

/**
 * IQ waits only when the OC could not be read or its issuer is not the solicitud's company.
 * The SAT classification is control information and never stops IQ or the CFDI draft.
 */
export function ocNeedsIqReview(input: { sameIssuer: boolean; hasCommercialMetadata: boolean; recognitionStatus?: string }) {
  return !input.sameIssuer || !input.hasCommercialMetadata ||
    Boolean(input.recognitionStatus && input.recognitionStatus !== "ACCEPTED");
}

export function requiresOcIqReview(solicitud: {
  ocIqReview?: OcReviewSignal;
  ocRecognition?: OcReviewSignal;
}, uploadId?: string): boolean {
  return [solicitud.ocIqReview, solicitud.ocRecognition].some(signal =>
    Boolean(signal?.uploadId && (!uploadId || signal.uploadId === uploadId) &&
      (signal.status === "REVIEW_REQUIRED" || signal.status === "UNREADABLE")),
  );
}
