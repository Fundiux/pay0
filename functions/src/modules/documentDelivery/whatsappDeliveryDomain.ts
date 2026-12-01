// Pure rules for automatic WhatsApp delivery of client documents through Hugo's connector.
// No Firestore, Storage or network here so every rule is unit-testable.
import { isWithinWorkingHours, OWNER_WORKING_HOURS } from "../whatsappAutoReply/domain";

/** The only agent whose enrolled connector may send documents to clients. */
export const DOCUMENT_SENDER_AGENT_ID = "hugo";

// ---------------------------------------------------------------------------
// Source types: the single extensible list. Add a new client document here.
// ---------------------------------------------------------------------------

export type DeliverySourceDefinition = {
  /** FILES sends attachments; TEXT sends one text message (for example a link). */
  kind: "FILES" | "TEXT";
  /** Client-facing name of the document, used in captions and neutral file names. */
  label: string;
  /** Upload documentTypes that make up the package, in send order (FILES only). */
  uploadTypes: readonly string[];
  /** Upload entityType of the documents (FILES only). */
  entityType?: "solicitudes" | "pagos" | "clientDispersions";
  /** Text kept in the historical `message` field of the job. */
  legacyMessage: string;
  /** Module/action that may prepare the job by hand. */
  manualPermission: { module: string; action: string };
};

export const WHATSAPP_DELIVERY_SOURCES = {
  FACTURA_PDF_XML: {
    kind: "FILES", label: "Factura", uploadTypes: ["FACTURA_PDF", "FACTURA_XML"], entityType: "solicitudes",
    legacyMessage: "compartimos folio solicitado", manualPermission: { module: "solicitudes", action: "uploadDocs" },
  },
  COMPLEMENTO_PAGO_PDF_XML: {
    kind: "FILES", label: "Complemento de pago", uploadTypes: ["COMPLEMENTO_PAGO_PDF", "COMPLEMENTO_PAGO_XML"], entityType: "pagos",
    legacyMessage: "compartimos complemento de pago", manualPermission: { module: "solicitudes", action: "uploadDocs" },
  },
  DISPERSION_COMPROBANTE: {
    kind: "FILES", label: "Comprobante de dispersión", uploadTypes: ["COMPROBANTE_DISPERSION"], entityType: "clientDispersions",
    legacyMessage: "compartimos comprobante", manualPermission: { module: "wallet", action: "dispersiones" },
  },
  COTIZACION_PDF: {
    kind: "FILES", label: "Cotización", uploadTypes: ["COTIZACION"], entityType: "solicitudes",
    legacyMessage: "compartimos cotizacion", manualPermission: { module: "solicitudes", action: "uploadDocs" },
  },
  CONSTANCIA_FIRMA_LINK: {
    kind: "TEXT", label: "Firma de constancia de recibido", uploadTypes: [],
    legacyMessage: "compartimos link de firma", manualPermission: { module: "solicitudes", action: "uploadDocs" },
  },
  // A short reply Hugo posts in a client group. Created only by the group reply runner; manual preparation refuses TEXT sources.
  GRUPO_RESPUESTA: {
    kind: "TEXT", label: "Respuesta en grupo", uploadTypes: [],
    legacyMessage: "respuesta en grupo", manualPermission: { module: "solicitudes", action: "uploadDocs" },
  },
  CONSTANCIA_FIRMADA_PDF: {
    kind: "FILES", label: "Constancia de recibido firmada", uploadTypes: ["CONSTANCIA_RECEPCION_SATISFACCION"], entityType: "solicitudes",
    legacyMessage: "compartimos constancia firmada", manualPermission: { module: "solicitudes", action: "uploadDocs" },
  },
  // The SAT cancellation receipt that IQ returns once an invoice is cancelled (PDF or XML as IQ delivers it).
  ACUSE_CANCELACION: {
    kind: "FILES", label: "Acuse de cancelación", uploadTypes: ["ACUSE_CANCELACION_CFDI"], entityType: "solicitudes",
    legacyMessage: "compartimos acuse de cancelacion", manualPermission: { module: "solicitudes", action: "uploadDocs" },
  },
  // Internal notice to the owner's internal group (never to a client): a client has no group or an agent is missing from it.
  AVISO_GRUPO_INTERNO: {
    kind: "TEXT", label: "Aviso interno de grupo", uploadTypes: [],
    legacyMessage: "aviso interno de grupo", manualPermission: { module: "solicitudes", action: "uploadDocs" },
  },
} as const satisfies Record<string, DeliverySourceDefinition>;

export type DeliverySourceType = keyof typeof WHATSAPP_DELIVERY_SOURCES;
export const DELIVERY_SOURCE_TYPES = Object.keys(WHATSAPP_DELIVERY_SOURCES) as DeliverySourceType[];

export function normalizeDeliverySourceType(value: unknown): DeliverySourceType | null {
  const text = String(value ?? "").trim().toUpperCase();
  return (DELIVERY_SOURCE_TYPES as string[]).includes(text) ? (text as DeliverySourceType) : null;
}

export function deliverySource(sourceType: DeliverySourceType): DeliverySourceDefinition {
  return WHATSAPP_DELIVERY_SOURCES[sourceType];
}

const clean = (value: unknown, max = 500) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const upper = (value: unknown) => clean(value, 120).toUpperCase();

/** An upload row that may complete an automatic package: active, READY, stored and scoped. */
export function isReadyUpload(row: Record<string, any> | null | undefined): boolean {
  return !!row && row.active === true && upper(row.status) === "READY" && !!clean(row.storagePath, 1200) && !!clean(row.rootId, 200);
}

/** Which source type an upload belongs to, or null when it never triggers a client delivery. */
export function sourceTypeForUpload(row: Record<string, any> | null | undefined): DeliverySourceType | null {
  if (!isReadyUpload(row)) return null;
  const type = upper(row!.documentType ?? row!.tipo ?? row!.type), entity = clean(row!.entityType, 80);
  if (["FACTURA_PDF", "FACTURA_XML"].includes(type) && upper(entity) === "SOLICITUDES") return "FACTURA_PDF_XML";
  // Only canonical complements (validated against the CFDI and sealed) carry a complementKey.
  if (["COMPLEMENTO_PAGO_PDF", "COMPLEMENTO_PAGO_XML"].includes(type) && entity === "pagos" && clean(row!.complementKey, 80) &&
      upper(row!.integritySealStatus) === "SEALED") return "COMPLEMENTO_PAGO_PDF_XML";
  if (type === "COMPROBANTE_DISPERSION" && entity === "clientDispersions") return "DISPERSION_COMPROBANTE";
  if (type === "COTIZACION" && entity === "solicitudes") return "COTIZACION_PDF";
  if (type === "ACUSE_CANCELACION_CFDI" && entity === "solicitudes") return "ACUSE_CANCELACION";
  // The receipt certificate is only sent once the client's signature is part of it.
  if (type === "CONSTANCIA_RECEPCION_SATISFACCION" && entity === "solicitudes" && clean(row!.constanciaSnapshot?.signatureUploadId, 200))
    return "CONSTANCIA_FIRMADA_PDF";
  return null;
}

/** Same stored object and version as before: a later metadata update must not send again. */
export function sameUploadVersion(before: Record<string, any> | null | undefined, after: Record<string, any> | null | undefined): boolean {
  if (!isReadyUpload(before) || !isReadyUpload(after)) return false;
  return clean(before!.storagePath, 1200) === clean(after!.storagePath, 1200) && clean(before!.sha256, 100) === clean(after!.sha256, 100) &&
    Number(before!.version || 0) === Number(after!.version || 0);
}

// ---------------------------------------------------------------------------
// Same-day catch-up: when the switch goes OFF -> ON, today's skipped documents are queued.
// ---------------------------------------------------------------------------

const MEXICO_TIME_ZONE = "America/Mexico_City";

function mexicoOffsetMs(utcMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: MEXICO_TIME_ZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(utcMs));
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  const wall = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour") % 24, part("minute"), part("second"));
  return wall - Math.floor(utcMs / 1000) * 1000;
}

/** Midnight that opens the America/Mexico_City calendar day containing `nowMs`, as epoch ms. */
export function mexicoDayStartMs(nowMs: number): number {
  const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: MEXICO_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(nowMs)).split("-").map(Number);
  const wallMidnight = Date.UTC(y, m - 1, d);
  let start = wallMidnight - mexicoOffsetMs(wallMidnight);
  start = wallMidnight - mexicoOffsetMs(start);
  return start;
}

function timeMs(value: any): number {
  if (typeof value?.toMillis === "function") return Number(value.toMillis()) || 0;
  if (value instanceof Date) return value.getTime();
  return 0;
}

/** When the upload became a client document: finalized time, else creation time (0 when unknown). */
export function uploadReadyAtMs(row: Record<string, any> | null | undefined): number {
  return timeMs(row?.finalizedAt) || timeMs(row?.createdAt);
}

/** The source type of an upload that became READY on the Mexico City day opened by `dayStartMs`, else null. */
export function sameDayCatchUpSourceType(row: Record<string, any> | null | undefined, dayStartMs: number): DeliverySourceType | null {
  const readyAt = uploadReadyAtMs(row);
  if (!readyAt || readyAt < dayStartMs || mexicoDayStartMs(readyAt) !== dayStartMs) return null;
  return sourceTypeForUpload(row);
}

// ---------------------------------------------------------------------------
// White-label texts. Built only from client-facing data, never PAY0, folios or despachos.
// ---------------------------------------------------------------------------

export type CaptionInput = { sourceType: DeliverySourceType; counterpartyName?: unknown; amount?: unknown; dateMs?: unknown; fileName?: unknown; link?: unknown };

const BRAND_OR_INTERNAL = /pay\s*-?\s*0|despacho/i;

/** A name is shown only when it carries no brand or internal reference. */
function safeName(value: unknown): string {
  const text = clean(value, 120);
  return text && !BRAND_OR_INTERNAL.test(text) ? text : "";
}

export function formatAmountMx(value: unknown): string {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return "";
  return new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN" }).format(amount);
}

export function formatDateMx(value: unknown): string {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return new Intl.DateTimeFormat("es-MX", { timeZone: "America/Mexico_City", day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(ms));
}

function counterpartyPhrase(sourceType: DeliverySourceType, name: string): string {
  if (!name) return "";
  if (sourceType === "DISPERSION_COMPROBANTE") return ` a ${name}`;
  return ` de ${name}`;
}

export function buildDeliveryCaption(input: CaptionInput): string {
  const source = deliverySource(input.sourceType);
  const name = safeName(input.counterpartyName), amount = formatAmountMx(input.amount), date = formatDateMx(input.dateMs);
  const head = `${source.label}${counterpartyPhrase(input.sourceType, name)}${amount ? ` por ${amount}` : ""}${date ? ` del ${date}` : ""}`;
  if (source.kind === "TEXT") {
    const link = clean(input.link, 600);
    return `Hola. Para confirmar la recepción${name ? ` de ${name}` : ""}${amount ? ` por ${amount}` : ""}, por favor firma la constancia en este enlace: ${link}`;
  }
  const file = clean(input.fileName, 160);
  return `${head}.${file ? ` Archivo: ${file}` : ""}`;
}

/** Neutral file name: never the stored name, which can carry internal folios. */
export function clientFacingFileName(input: { sourceType: DeliverySourceType; documentType?: unknown; contentType?: unknown; storagePath?: unknown; dateMs?: unknown }): string {
  const source = deliverySource(input.sourceType);
  const path = clean(input.storagePath, 1200).toLowerCase(), contentType = clean(input.contentType, 120).toLowerCase(), type = upper(input.documentType);
  const extension = type.endsWith("_XML") || contentType.includes("xml") || path.endsWith(".xml") ? "xml"
    : contentType.includes("png") || path.endsWith(".png") ? "png"
    : contentType.includes("jpeg") || path.endsWith(".jpg") || path.endsWith(".jpeg") ? "jpg" : "pdf";
  const date = formatDateMx(input.dateMs).replace(/\//g, "-");
  const base = source.label.normalize("NFD").replace(/[̀-ͯ]/g, "");
  return `${base}${date ? ` ${date}` : ""}.${extension}`;
}

// ---------------------------------------------------------------------------
// Hugo's hours: Mon-Fri 7:30-19:30, Sat 8:00-15:00, America/Mexico_City.
// ---------------------------------------------------------------------------

export function isWithinHugoHours(nowMs: number): boolean {
  return isWithinWorkingHours(OWNER_WORKING_HOURS, nowMs);
}

// ---------------------------------------------------------------------------
// Destination: only the client's group, when Hugo's connector sees it.
// ---------------------------------------------------------------------------

export type DestinationCandidate = { safeDocId: string; chatId: string; chatName: string; chatType: "GROUP" | "CONTACT"; destinationType: "CLIENT_GROUP" | "ADDITIONAL" | "CLIENT_PRIMARY"; phone?: string; connectorId: string };

export type DestinationInputs = {
  assignment: { groupChatId?: unknown; groupName?: unknown } | null;
  /** Hugo's synced row for the assigned group, if his binding sees it. */
  hugoGroup: { bindingId: string; chatId?: unknown; name?: unknown; isGroup?: unknown; active?: unknown; rootId?: unknown } | null;
  rootId: string;
};

// Client documents go only to the client's WhatsApp group. There is no private or legacy fallback:
// without a usable group nothing is sent and the reason is reported.
export type DestinationChoice =
  | { source: "CLIENT_GROUP"; destinations: DestinationCandidate[] }
  | { source: "NONE"; reason: "NO_GROUP_ASSIGNED" | "GROUP_NOT_VISIBLE"; destinations: [] };

export function chooseDeliveryDestination(input: DestinationInputs): DestinationChoice {
  const groupChatId = clean(input.assignment?.groupChatId, 200);
  const group = input.hugoGroup;
  if (groupChatId && group && clean(group.chatId, 200) === groupChatId && group.isGroup === true && group.active === true && clean(group.rootId, 200) === input.rootId && groupChatId.endsWith("@g.us")) {
    return { source: "CLIENT_GROUP", destinations: [{ safeDocId: encodeURIComponent(groupChatId), chatId: groupChatId,
      chatName: clean(group.name, 160) || clean(input.assignment?.groupName, 160) || "Grupo WhatsApp", chatType: "GROUP", destinationType: "CLIENT_GROUP", connectorId: group.bindingId }] };
  }
  return { source: "NONE", reason: groupChatId ? "GROUP_NOT_VISIBLE" : "NO_GROUP_ASSIGNED", destinations: [] };
}

// ---------------------------------------------------------------------------
// Client group completeness: the three customer-facing agents must be in every client group.
// ---------------------------------------------------------------------------

export const REQUIRED_GROUP_AGENTS = ["hugo", "maria", "sofia"] as const;

export type GroupAgentCheck =
  | { status: "OK" }
  | { status: "NO_GROUP_ASSIGNED" }
  /** missing: connected agents whose connector does not see the group. notConnected: agents without an active connector. */
  | { status: "AGENTS_MISSING"; missing: string[]; notConnected: string[] };

export function checkClientGroupAgents(input: {
  rootId: string;
  groupChatId: unknown;
  bindings: Array<{ id: unknown; agentId?: unknown; state?: unknown; rootId?: unknown }>;
  chats: Array<{ bindingId?: unknown; chatId?: unknown; isGroup?: unknown; active?: unknown; rootId?: unknown }>;
}): GroupAgentCheck {
  const groupChatId = clean(input.groupChatId, 200);
  if (!groupChatId) return { status: "NO_GROUP_ASSIGNED" };
  const missing: string[] = [], notConnected: string[] = [];
  for (const agentId of REQUIRED_GROUP_AGENTS) {
    const binding = input.bindings.find((row) => clean(row.agentId, 64).toLowerCase() === agentId && upper(row.state) === "ACTIVE" && clean(row.rootId, 200) === input.rootId);
    if (!binding) { notConnected.push(agentId); continue; }
    const sees = input.chats.some((row) => clean(row.bindingId, 200) === clean(binding.id, 200) && clean(row.chatId, 200) === groupChatId &&
      row.isGroup === true && row.active === true && clean(row.rootId, 200) === input.rootId);
    if (!sees) missing.push(agentId);
  }
  return missing.length || notConnected.length ? { status: "AGENTS_MISSING", missing, notConnected } : { status: "OK" };
}

/** Start of 2026-11-24 in Mexico City (UTC-6): what IQ shows dated before this is the backlog the clients already have. */
export const RECOVERED_BACKLOG_CUTOFF_MS = Date.UTC(2026, 10, 24, 6, 0, 0);

const millisOf = (value: unknown): number => typeof value === "number" ? value : value instanceof Date ? value.getTime() : typeof (value as { toMillis?: unknown } | null)?.toMillis === "function" ? (value as { toMillis: () => number }).toMillis() : 0;

/**
 * A record the daily sync recovered from IQ (solicitud or dispersion) keeps its original date. When that date is 2026-11-23
 * or earlier it is backlog: its documents are stored with it and never sent, the client already has them. From 2026-11-24 on
 * everything recovered is sent, even when it arrives late, because it is current business. Without a readable original date it
 * counts as backlog. Owner decision 2026-11-24.
 */
export function isBacklogRecoveredRecord(record: Record<string, unknown> | null | undefined): boolean {
  if (!record || record.source !== "IQ_IMPORT" || record.importMode !== "DAILY_SYNC") return false;
  const ms = millisOf(record.createdAt);
  return !(ms > 0) || ms < RECOVERED_BACKLOG_CUTOFF_MS;
}
export const isBacklogRecoveredSolicitud = isBacklogRecoveredRecord;
export const isBacklogRecoveredDispersion = isBacklogRecoveredRecord;

// Users whose dispersion receipts are never sent by WhatsApp (owner decision 2026-11-30): BETELL. EBASOR's keep being sent.
export const RECEIPT_BLOCKED_OWNER_IDS: ReadonlySet<string> = new Set(["lcOz4nO5DTbksM3Lbz3hJcCpCdu1"]);

/**
 * True when the receipt must stay inside: it pays a user's own account (owner decision 2026-12-01), the dispersion or its
 * client belongs to a blocked user, or the dispersion cannot be read.
 */
export function isDispersionReceiptBlocked(dispersion: Record<string, unknown> | null | undefined, client: Record<string, unknown> | null | undefined,
  method?: Record<string, unknown> | null): boolean {
  if (!dispersion) return true;
  if (method?.internalAccount === true || clean(method?.sourceType, 40) === "PERSONAL_COMMISSION") return true;
  return [dispersion.adminId, dispersion.ownerUid, client?.adminId, client?.createdBy, client?.managedByUserId, client?.ownerId]
    .some((id) => RECEIPT_BLOCKED_OWNER_IDS.has(clean(id, 200)));
}

const AGENT_LABEL: Record<string, string> = { hugo: "Hugo", maria: "María", sofia: "Sofía" };
const agentNames = (ids: string[]) => ids.map((id) => AGENT_LABEL[id] || id).join(", ");

/** Text of the internal notice, or null when the client's group is complete. */
export function buildGroupAlertText(input: { clientName: unknown; check: GroupAgentCheck; userName?: unknown }): string | null {
  const name = clean(input.clientName, 120) || "Un cliente";
  const check = input.check;
  if (check.status === "OK") return null;
  if (check.status === "NO_GROUP_ASSIGNED") {
    // Named after whoever uploaded it, so the team knows right away whose movement it is.
    const who = clean(input.userName, 120);
    if (who) return `Aviso: el usuario ${who} subió una solicitud del cliente ${name}, pero no tengo acceso a un grupo de WhatsApp para ese cliente porque aún no tiene uno asignado. Asigna un grupo para poder avisarle y enviarle sus documentos.`;
    return `Aviso: el cliente ${name} tiene una solicitud nueva y no tiene grupo de WhatsApp asignado. Asigna un grupo para poder enviarle sus documentos.`;
  }
  const parts: string[] = [];
  if (check.missing.length) parts.push(`en el grupo del cliente ${name} falta${check.missing.length > 1 ? "n" : ""}: ${agentNames(check.missing)}. Agrégal${check.missing.length > 1 ? "os" : "o"} al grupo`);
  if (check.notConnected.length) parts.push(`${agentNames(check.notConnected)} no tiene${check.notConnected.length > 1 ? "n" : ""} una conexión activa de WhatsApp`);
  return `Aviso: ${parts.join(". ")}.`;
}

// ---------------------------------------------------------------------------
// Delivery lease state machine. A delivery is never sent twice.
// ---------------------------------------------------------------------------

export const DELIVERY_LEASE_MS = 3 * 60 * 1000;

/** Delivery statuses that must never be reset by routing or release. */
export const PROTECTED_DELIVERY_STATUSES = ["SENT", "SENDING", "SEND_UNCERTAIN"] as const;

export type LeaseRow = { status?: unknown; lease?: { leaseId?: unknown; bindingId?: unknown; generation?: unknown; expiresAtMs?: unknown } | null; attemptStartedAtMs?: unknown };

export type ClaimDecision = "CLAIM" | "RECLAIM_EXPIRED" | "MARK_UNCERTAIN" | "SKIP";

export function decideClaim(row: LeaseRow, nowMs: number): ClaimDecision {
  const status = upper(row.status);
  if (status === "PENDING_SEND") return "CLAIM";
  if (status !== "SENDING") return "SKIP";
  const expires = Number(row.lease?.expiresAtMs || 0);
  if (expires > nowMs) return "SKIP";
  // An attempt may have reached WhatsApp: never send again without a human.
  return Number(row.attemptStartedAtMs || 0) > 0 ? "MARK_UNCERTAIN" : "RECLAIM_EXPIRED";
}

export type ReportOutcome = "ATTEMPT" | "SENT" | "ERROR" | "UNCERTAIN";
export type ReportDecision =
  | { action: "ATTEMPT_AUTHORIZED" }
  | { action: "MARK_SENT" }
  | { action: "ALREADY_SENT" }
  | { action: "MARK_ERROR" }
  | { action: "MARK_UNCERTAIN" }
  | { action: "REJECT"; reason: string };

export function decideReport(row: LeaseRow, report: { outcome: ReportOutcome; leaseId: string; bindingId: string; generation: number }, nowMs: number): ReportDecision {
  const status = upper(row.status), lease = row.lease || {};
  const sameLease = clean(lease.leaseId, 80) === report.leaseId && clean(lease.bindingId, 200) === report.bindingId && Number(lease.generation) === report.generation;
  if (!sameLease) return { action: "REJECT", reason: "LEASE_MISMATCH" };
  const attempted = Number(row.attemptStartedAtMs || 0) > 0;
  if (report.outcome === "ATTEMPT") {
    if (status !== "SENDING") return { action: "REJECT", reason: "NOT_SENDING" };
    if (attempted) return { action: "REJECT", reason: "ALREADY_ATTEMPTED" };
    if (Number(lease.expiresAtMs || 0) <= nowMs) return { action: "REJECT", reason: "LEASE_EXPIRED" };
    return { action: "ATTEMPT_AUTHORIZED" };
  }
  if (report.outcome === "SENT") {
    if (status === "SENT") return { action: "ALREADY_SENT" };
    if (!attempted) return { action: "REJECT", reason: "NOT_ATTEMPTED" };
    // A late SENT is the truth and also resolves an uncertainty raised by an expired lease.
    if (status === "SENDING" || status === "SEND_UNCERTAIN") return { action: "MARK_SENT" };
    return { action: "REJECT", reason: "STATUS_CHANGED" };
  }
  if (status !== "SENDING") return { action: "REJECT", reason: "NOT_SENDING" };
  // A failure after the attempt started may still have reached the chat.
  if (report.outcome === "ERROR" && !attempted) return { action: "MARK_ERROR" };
  return { action: "MARK_UNCERTAIN" };
}

/** Job status derived from its deliveries. */
export function aggregateJobStatus(statuses: unknown[], fallback: string): string {
  const list = statuses.map(upper).filter(status => status && status !== "OMITTED");
  if (!list.length) return fallback;
  if (list.includes("SENDING")) return "SENDING";
  if (list.includes("PENDING_SEND")) return "READY_FOR_SEND";
  if (list.includes("SEND_UNCERTAIN")) return "BLOCKED_UNCERTAIN";
  if (list.some(status => status === "PENDING_MANUAL_RELEASE")) return fallback;
  const sent = list.filter(status => status === "SENT").length;
  if (sent === list.length) return "SENT";
  return sent > 0 ? "ERROR_PARTIAL" : "ERROR";
}

// ---------------------------------------------------------------------------
// Recovery after Hugo was offline. Only what is certainly safe is retried by itself.
// ---------------------------------------------------------------------------

/** A job older than this is never resurrected by the sweep: a client should not receive yesterday's document by surprise. */
export const AUTO_RETRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const AUTO_RETRY_MAX_ATTEMPTS = 3;
/** Wait after a failure before trying again, so a flapping connection is not hammered. */
export const AUTO_RETRY_BACKOFF_MS = 10 * 60 * 1000;
/** Failures that happened before anything reached WhatsApp and may pass on their own. A permanent one (bad destination, missing file) is not here. */
export const AUTO_RETRY_CODES: ReadonlySet<string> = new Set(["DOCUMENT_DOWNLOAD_FAILED", "PRE_SEND_FAILED", "FILE_SIGNING_FAILED", "SEND_FAILED_BEFORE_ATTEMPT"]);

const createdMsOf = (job: Record<string, unknown>) => millisOf(job.createdAt);
const jobInRecoveryWindow = (job: Record<string, unknown>, nowMs: number) => {
  const created = createdMsOf(job);
  return upper(job.origin) === "AUTOMATIC" && created >= RECOVERED_BACKLOG_CUTOFF_MS && nowMs - created <= AUTO_RETRY_MAX_AGE_MS;
};

/**
 * RETRY puts a failed delivery back in the queue. Never for SEND_UNCERTAIN (a person decides), never for a delivery
 * that reached the attempt step, never for a manual job, a job older than 24 h or one created before the backlog cutoff.
 */
export function decideAutoRetry(input: { delivery: Record<string, unknown>; job: Record<string, unknown>; nowMs: number }): "RETRY" | "SKIP" {
  const { delivery, job, nowMs } = input;
  if (upper(delivery.status) !== "ERROR" || delivery.retryBlocked === true) return "SKIP";
  if (!AUTO_RETRY_CODES.has(clean(delivery.lastError, 80))) return "SKIP";
  if (Number(delivery.attemptStartedAtMs || 0) > 0) return "SKIP";
  if (Number(delivery.autoRetryCount || 0) >= AUTO_RETRY_MAX_ATTEMPTS) return "SKIP";
  if (!jobInRecoveryWindow(job, nowMs)) return "SKIP";
  const failedAt = millisOf(delivery.errorAt);
  if (failedAt > 0 && nowMs - failedAt < AUTO_RETRY_BACKOFF_MS) return "SKIP";
  return "RETRY";
}

/** An automatic job that has no destination only because Hugo did not see the client's group yet; the group exists. */
export function shouldRerouteWaitingJob(job: Record<string, unknown>, nowMs: number): boolean {
  return upper(job.status) === "READY_FOR_MANUAL_SEND" && Number(job.targetDestinationsCount || 0) === 0
    && upper(job.targetResolutionStatus) === "CLIENT_GROUP_NOT_VISIBLE" && jobInRecoveryWindow(job, nowMs);
}

export const DELIVERY_ALERT_UNCLAIMED_MS = 15 * 60 * 1000;
export const DELIVERY_ALERT_HEARTBEAT_MS = 5 * 60 * 1000;

/** At most one internal notice per hour while documents stay unclaimed. */
export const DELIVERY_ALERT_NOTICE_EVERY_MS = 60 * 60 * 1000;

/** Text of the internal notice. No client names, folios or ids: only how many and for how long. */
export function deliveryAlertNoticeText(alert: { unclaimedCount: number; oldestUnclaimedMinutes: number }): string {
  const count = Math.max(0, Math.floor(alert.unclaimedCount));
  const documents = count === 1 ? "1 documento para un cliente lleva" : `${count} documentos para clientes llevan`;
  const oldest = alert.oldestUnclaimedMinutes > 0 ? ` (el más antiguo, ${Math.floor(alert.oldestUnclaimedMinutes)} minutos)` : "";
  return `Aviso: ${documents} más de 15 minutos sin enviarse${oldest}. Estoy conectado, pero no he podido tomarlos. Revisen la cola de envíos en WhatsApp.`;
}

export type DeliveryAlert = { active: boolean; heartbeatMissing: boolean; unclaimedCount: number; oldestUnclaimedMinutes: number };

/**
 * Hugo's hours only. heartbeatMissing: no heartbeat for more than 5 minutes. unclaimed: documents released more than
 * 15 minutes ago that nobody claimed, counted only when the hours have been open for at least that long (a document released
 * after closing is not "late" at 7:30 sharp).
 */
export function evaluateDeliveryAlert(input: { nowMs: number; heartbeatAgeMs: number | null; releasedAtMs: number[] }): DeliveryAlert {
  const { nowMs } = input;
  const openThroughout = isWithinHugoHours(nowMs) && isWithinHugoHours(nowMs - DELIVERY_ALERT_UNCLAIMED_MS);
  if (!isWithinHugoHours(nowMs)) return { active: false, heartbeatMissing: false, unclaimedCount: 0, oldestUnclaimedMinutes: 0 };
  const heartbeatMissing = input.heartbeatAgeMs === null || input.heartbeatAgeMs > DELIVERY_ALERT_HEARTBEAT_MS;
  const late = openThroughout ? input.releasedAtMs.filter(ms => ms > 0 && nowMs - ms > DELIVERY_ALERT_UNCLAIMED_MS) : [];
  const oldest = late.length ? Math.floor((nowMs - Math.min(...late)) / 60000) : 0;
  return { active: heartbeatMissing || late.length > 0, heartbeatMissing, unclaimedCount: late.length, oldestUnclaimedMinutes: oldest };
}
