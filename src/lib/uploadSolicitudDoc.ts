import { traceDocumentOperation } from "@/lib/operationTiming";
import { CALLABLES } from "@/lib/callableNames";
import { httpsCallable } from "firebase/functions";
import { ref, uploadBytesResumable, getDownloadURL } from "firebase/storage";
import { functions, storage } from "@/lib/firebaseClient";
import { MATERIALIDAD_CANONICAL_DOCUMENTS } from "@/canonicos/materialidad";

import { prepareOrdenCompraForUpload, type OrdenCompraUploadCopy } from "@/lib/prepareOrdenCompraAttachment";

export const MAX_SOLICITUD_DOCUMENT_SIZE_BYTES = 1024 * 1024;

export const SOLICITUD_DOCUMENT_TYPES = MATERIALIDAD_CANONICAL_DOCUMENTS.map(({ value, label, accept }) => ({ value, label, accept }));

export type SolicitudDocumentType = typeof SOLICITUD_DOCUMENT_TYPES[number]["value"];

async function computeFileSha256(file: File): Promise<string> {
  try {
    if (typeof crypto === "undefined" || !crypto.subtle) return "";
    const buffer = await file.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return "";
  }
}

type InitResp = {
  ok: boolean;
  uploadId: string;
  storagePath: string;
  documentType: SolicitudDocumentType;
};

// Retain the same upload identity across a recoverable Storage/finalize failure.
// Files stay in memory only; no business data or document is persisted locally.
const checkpoints = new WeakMap<File, Map<string, { requestId: string; uploadId?: string; storagePath?: string; uploaded: boolean }>>();

const preparedOrders = new WeakMap<File, Map<string, Promise<OrdenCompraUploadCopy>>>();

export async function uploadSolicitudDoc(opts: {
  solicitudId: string;
  documentType: SolicitudDocumentType;
  customDocumentTypeLabel?: string;
  file: File;
  onProgress?: (pct: number) => void;
  // Called when the light copy of an OC could not be prepared and the original file was uploaded instead.
  onWarning?: (message: string) => void;
}) {
  const { solicitudId, documentType, customDocumentTypeLabel, onProgress, onWarning } = opts;
  let file = opts.file;
  let lightCopyWarning = "";
  if (documentType === "ORDEN_COMPRA") {
    let bySolicitud = preparedOrders.get(file);
    if (!bySolicitud) {
      bySolicitud = new Map();
      preparedOrders.set(file, bySolicitud);
    }
    let prepared = bySolicitud.get(solicitudId);
    if (!prepared) {
      const orders = bySolicitud;
      const classify = httpsCallable<
        { solicitudId: string; lines: { productCode: string; unit: string; description: string }[] },
        { lines: { line: number; productCode?: string; unitCode?: string; method?: string }[] }
      >(functions, CALLABLES.classifySolicitudOcForUpload);
      // The decision (light copy or original) is cached so a retry keeps the same file and upload identity.
      prepared = prepareOrdenCompraForUpload(file, MAX_SOLICITUD_DOCUMENT_SIZE_BYTES, async (lines) => {
        const response = await classify({ solicitudId, lines });
        return response.data.lines;
      });
      orders.set(solicitudId, prepared);
    }
    const copy = await prepared;
    file = copy.file;
    if (copy.fallbackReason) {
      // Clients never see the PAY0 brand: the reason is shown without it, the log keeps the original text.
      lightCopyWarning = `No se pudo preparar la versión ligera de la OC; se subió el archivo original. Motivo: ${copy.fallbackReason.replace(/\bPAY0\b/g, "El sistema")}`;
      console.warn("[PAY0_OC_LIGHT_COPY_FALLBACK]", { solicitudId, fileName: opts.file.name, reason: copy.fallbackReason });
      onWarning?.(lightCopyWarning);
    }
  }

  if (file.size > MAX_SOLICITUD_DOCUMENT_SIZE_BYTES) {
    throw new Error("El archivo excede el limite de 1 MB.");
  }

  const sha256 = await computeFileSha256(file);
  const key = `${solicitudId}:${documentType}:${customDocumentTypeLabel || ""}`;
  let files = checkpoints.get(file);
  if (!files) { files = new Map(); checkpoints.set(file, files); }
  let checkpoint = files.get(key);
  if (!checkpoint) {
    checkpoint = { requestId: crypto.randomUUID(), uploaded: false };
    files.set(key, checkpoint);
  }
  traceDocumentOperation("document_upload_started_at", solicitudId);
  if (!checkpoint.uploadId) {
    const init = httpsCallable(functions, CALLABLES.initSolicitudDocumentUpload);
    const initRes = await init({
      solicitudId, documentType, uploadRequestId: checkpoint.requestId,
      customDocumentTypeLabel: documentType === "OTRO" ? String(customDocumentTypeLabel || "").trim() : "",
      originalName: file.name, contentType: file.type || "application/octet-stream",
      sizeBytes: file.size, sha256, integrityHashAlgorithm: sha256 ? "SHA-256" : "",
    });
    const { uploadId, storagePath } = initRes.data as InitResp;
    if (!uploadId || !storagePath) throw new Error("initSolicitudDocumentUpload no devolvio uploadId/storagePath");
    Object.assign(checkpoint, { uploadId, storagePath });
  }
  const { uploadId, storagePath } = checkpoint;
  if (!uploadId || !storagePath) throw new Error("Identidad de carga incompleta.");

  const storageRef = ref(storage, storagePath);
  if (!checkpoint.uploaded) {
    const task = uploadBytesResumable(storageRef, file, {
      contentType: file.type || "application/octet-stream",
      customMetadata: {
          uploadid: uploadId,
          sha256,
          integrityHashAlgorithm: sha256 ? "SHA-256" : "",
          integritySealVersion: "PAY0-MATERIALIDAD-V1",
        },
    });

    await new Promise<any>((resolve, reject) => {
      task.on(
        "state_changed",
        (s) => {
          if (onProgress && s.totalBytes) {
            onProgress(Math.round((s.bytesTransferred / s.totalBytes) * 100));
          }
        },
        reject,
        () => resolve(task.snapshot)
      );
    });

    checkpoint.uploaded = true;
    traceDocumentOperation("document_uploaded_at", solicitudId);
  }

  const finalize = httpsCallable(functions, CALLABLES.finalizeSolicitudDocumentUpload);
  const finalizeRes = await finalize({ uploadId, storagePath });
  const result = finalizeRes.data as any;
  if (result?.ok !== true || result.uploadId !== uploadId || result.solicitudId !== solicitudId || result.status !== "READY" || result.active !== true || result.materialityConfirmed !== true) {
    throw new Error("No se pudo confirmar el documento y su vinculo con Materialidad. Reintenta esta misma solicitud.");
  }
  traceDocumentOperation("document_finalized_at", solicitudId, result.documentFinalizedAt);

  // A download-link failure must not prevent authoritative finalization.
  const downloadURL = await getDownloadURL(storageRef).catch(() => "");

  return {
    uploadId,
    storagePath,
    downloadURL,
    lightCopyWarning,
    ...(finalizeRes.data as any),
  };
}
