/**
 * What a client needs before a solicitud can get its folio. The server rejects
 * the creation without these, so the bulk preview says it before uploading.
 */
export function clientFolioDataErrors(client: { createdBy?: unknown; clientNumber?: unknown } | null | undefined): string[] {
  if (!client) return [];
  return [
    String(client.createdBy ?? "").trim() ? "" : "Al cliente le falta el usuario que lo creó. Pide que se corrija antes de crear la solicitud.",
    Number(client.clientNumber ?? 0) > 0 ? "" : "Al cliente le falta su número de cliente. Pide que se corrija antes de crear la solicitud.",
  ].filter(Boolean);
}
