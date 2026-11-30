type OcReviewSignal = { uploadId?: string; status?: string };

export const OC_IQ_REVIEW_MESSAGE = "Orden de compra en revisión. Corrige y vuelve a cargar el Excel en el mismo folio.";

export function requiresOcIqReview(solicitud: {
  ocIqReview?: OcReviewSignal;
  ocRecognition?: OcReviewSignal;
  ocSatClassification?: OcReviewSignal;
}, uploadId?: string): boolean {
  return [solicitud.ocIqReview, solicitud.ocRecognition, solicitud.ocSatClassification].some(signal =>
    Boolean(signal?.uploadId && (!uploadId || signal.uploadId === uploadId) &&
      (signal.status === "REVIEW_REQUIRED" || signal.status === "UNREADABLE")),
  );
}
