import * as admin from "firebase-admin";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { logActivity } from "../../utils/logActivity";
import { findDocumentSenderBinding } from "./whatsappRoutes";
import { isWithinHugoHours, RECEIPT_BLOCKED_OWNER_IDS } from "./whatsappDeliveryDomain";
import { sendGateBlock, USER_SEND_FIELD, WAITING_USER_STATUS } from "./whatsappUserSendGate";
import { INTERNAL_GROUPS } from "./internalGroupOwner";
import { INTERNAL_NOTICES_FIELD, internalNoticesEnabled } from "./whatsappInternalNoticePause";

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;
const HEARTBEAT_STALE_MS = 90 * 1000;

function cleanText(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function asRecord(value: unknown): Record<string, any> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, any>;
  }
  return {};
}

function timestampIso(value: unknown): string | null {
  if (!value) return null;

  const candidate = value as {
    toDate?: () => Date;
    toMillis?: () => number;
  };

  try {
    if (typeof candidate.toDate === "function") {
      return candidate.toDate().toISOString();
    }

    if (typeof candidate.toMillis === "function") {
      return new Date(candidate.toMillis()).toISOString();
    }

    if (value instanceof Date) {
      return value.toISOString();
    }
  } catch {
    return null;
  }

  return null;
}

type AuthContext = {
  uid: string;
  role: string;
  rootId: string;
  user: Record<string, any>;
};

async function getAuthContext(request: any): Promise<AuthContext> {
  const uid = cleanText(request.auth?.uid);

  if (!uid) {
    throw new HttpsError("unauthenticated", "Sesion requerida.");
  }

  const userSnap = await db.collection("users").doc(uid).get();

  if (!userSnap.exists) {
    throw new HttpsError(
      "permission-denied",
      "Usuario PAY0 no encontrado.",
    );
  }

  const user = asRecord(userSnap.data());
  const token = asRecord(request.auth?.token);

  const role = cleanText(
    token.role ??
      token.userRole ??
      user.role ??
      user.supervisorRole,
  ).toLowerCase();

  const rootId =
    cleanText(
      token.rootId ??
        token.root_id ??
        user.rootId ??
        uid,
    ) || uid;

  return {
    uid,
    role,
    rootId,
    user,
  };
}

function assertSuperAdmin(auth: AuthContext): void {
  if (auth.role !== "superadmin") {
    throw new HttpsError(
      "permission-denied",
      "Solo Super Admin puede configurar la automatizacion WhatsApp.",
    );
  }
}

function actorName(auth: AuthContext): string {
  return (
    cleanText(
      auth.user.username ??
        auth.user.displayName ??
        auth.user.name ??
        auth.user.email,
    ) || auth.uid
  );
}

function normalizeConnectorStatus(value: unknown): string {
  return cleanText(value).toUpperCase() || "UNKNOWN";
}

/** The last stored "Hugo is not sending" evaluation (written by the recovery sweep), or null when it never ran or is not active. */
function deliveryAlertOf(data: Record<string, any> | undefined) {
  if (!data || data.active !== true) return null;
  return {
    heartbeatMissing: data.heartbeatMissing === true,
    unclaimedCount: Number(data.unclaimedCount || 0),
    oldestUnclaimedMinutes: Number(data.oldestUnclaimedMinutes || 0),
  };
}

/** Readiness comes from Hugo's enrolled connector (the only sender), never the historic "default" connector. */
export async function readWhatsAppAutomationState(rootId: string) {
  const [configSnap, binding, alertSnap] = await Promise.all([
    db.collection("whatsappAutomationConfigs").doc(rootId).get(),
    findDocumentSenderBinding(db, rootId),
    db.collection("whatsappDeliveryAlerts").doc(rootId).get(),
  ]);
  const connectorSnap = binding
    ? await db.collection("whatsappQrConnectors").doc(binding.id).get()
    : null;

  const config = configSnap.exists
    ? asRecord(configSnap.data())
    : {};

  const connector = connectorSnap?.exists
    ? asRecord(connectorSnap.data())
    : {};
  const senderBound = !!binding && cleanText(connector.rootId || rootId) === rootId;

  const enabled = config.enabled === true;
  const rawConnectorStatus = normalizeConnectorStatus(
    connector.status,
  );

  const heartbeatValue = connector.lastSeenAt as
    | { toMillis?: () => number }
    | undefined;

  const lastHeartbeatAtMs =
    typeof heartbeatValue?.toMillis === "function"
      ? heartbeatValue.toMillis()
      : 0;

  const heartbeatAgeMs =
    lastHeartbeatAtMs > 0
      ? Math.max(0, Date.now() - lastHeartbeatAtMs)
      : null;

  const heartbeatFresh =
    heartbeatAgeMs !== null &&
    heartbeatAgeMs <= HEARTBEAT_STALE_MS;

  const connectorConnected =
    rawConnectorStatus === "CONNECTED" &&
    heartbeatFresh;

  const connectorStatus =
    rawConnectorStatus === "CONNECTED" &&
    !heartbeatFresh
      ? "STALE"
      : rawConnectorStatus;

  return {
    enabled,
    configured: configSnap.exists,

    effectiveReady:
      enabled &&
      connectorConnected &&
      senderBound,

    withinSendingHours: isWithinHugoHours(Date.now()),

    deliveryAlert: deliveryAlertOf(alertSnap.data()),

    connector: {
      id: "hugo",
      agentName: "Hugo",
      bound: senderBound,
      status: connectorStatus,
      rawStatus: rawConnectorStatus,
      connected: connectorConnected,
      heartbeatFresh,
      heartbeatAgeSeconds:
        heartbeatAgeMs === null
          ? null
          : Math.floor(heartbeatAgeMs / 1000),

      lastHeartbeatAt:
        timestampIso(connector.lastSeenAt),

      phoneLabel: senderBound ? "Conexión de Hugo" : null,

      authClientId: null,

      chatsCount:
        Number(connector.chatsCount ?? 0) || 0,

      sendEnabled:
        senderBound,

      lastChatsSyncedAt:
        timestampIso(connector.lastChatsSyncedAt),

      lastSeenAt:
        timestampIso(connector.lastSeenAt),

      error:
        cleanText(
          connector.error ??
            connector.lastError,
        ) || null,
    },

    updatedAt:
      timestampIso(config.updatedAt),

    updatedBy:
      cleanText(config.updatedBy) || null,
  };
}

const waitingJobs = (rootId: string) => db.collection("documentDeliveryJobs").where("rootId", "==", rootId).where("status", "==", WAITING_USER_STATUS).limit(500).get();

/** Puts back in Hugo's queue what was waiting and may be sent now. The claim gate checks every one again before sending. */
async function releaseWaitingJobs(rootId: string): Promise<number> {
  const [jobs, config] = await Promise.all([waitingJobs(rootId), db.collection("whatsappAutomationConfigs").doc(rootId).get()]);
  let released = 0;
  for (const job of jobs.docs) {
    const block = await sendGateBlock(db, (ref) => ref.get(), config.data(), {
      sourceType: job.get("sourceType"), sourceId: job.get("sourceId"), clienteId: job.get("clienteId"), internalTeam: job.get("internalTeam"),
    });
    if (block?.reason === "USER_SEND_OFF") {
      await job.ref.update({ waitingUserIds: block.waitingUserIds });
      continue;
    }
    await job.ref.update({ status: "READY_FOR_SEND", waitingUserIds: FieldValue.delete(), releasedAt: FieldValue.serverTimestamp(),
      releasedAtMs: Date.now(), updatedAt: FieldValue.serverTimestamp() });
    released += 1;
  }
  return released;
}

/** The users who own clients (superadmin and admin) of this root, each with their send switch. */
async function listUserSendSwitches(rootId: string) {
  const [users, rootUser, config, waiting, internalGroups] = await Promise.all([
    db.collection("users").where("rootId", "==", rootId).limit(200).get(),
    db.collection("users").doc(rootId).get(),
    db.collection("whatsappAutomationConfigs").doc(rootId).get(),
    waitingJobs(rootId),
    db.collection(INTERNAL_GROUPS).where("rootId", "==", rootId).limit(200).get(),
  ]);
  const withInternalGroup = new Set(internalGroups.docs.map((doc) => cleanText(doc.get("ownerAdminId"))));
  const switches = asRecord(config.get(USER_SEND_FIELD));
  const byId = new Map<string, Record<string, any>>(users.docs.map((doc) => [doc.id, asRecord(doc.data())]));
  if (rootUser.exists) byId.set(rootUser.id, asRecord(rootUser.data()));
  return [...byId]
    .filter(([, user]) => ["superadmin", "admin"].includes(cleanText(user.role).toLowerCase()) && user.active !== false)
    .map(([userId, user]) => ({
      userId,
      name: cleanText(user.username || user.nombreUsuario || user.displayName || user.nombre) || "Usuario sin nombre",
      enabled: switches[userId] === true,
      receiptsAlwaysBlocked: RECEIPT_BLOCKED_OWNER_IDS.has(userId),
      hasInternalGroup: withInternalGroup.has(userId),
      internalNoticesEnabled: internalNoticesEnabled(config.data(), userId),
      waiting: waiting.docs.filter((job) => (job.get("waitingUserIds") || []).includes(userId)).length,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "es"));
}

export const setWhatsAppUserSendEnabled = onCall({ cors: true, timeoutSeconds: 30, memory: "256MiB" }, async (request) => {
  const auth = await getAuthContext(request);
  assertSuperAdmin(auth);
  const userId = cleanText(request.data?.userId);
  const enabled = request.data?.enabled;
  const notices = request.data?.internalNoticesEnabled;
  // One change per call: the user's send switch, or the notices to the user's internal group.
  if (!userId || (typeof enabled === "boolean") === (typeof notices === "boolean")) throw new HttpsError("invalid-argument", "Usuario y un solo cambio requeridos.");
  const target = (await listUserSendSwitches(auth.rootId)).find((user) => user.userId === userId);
  if (!target) throw new HttpsError("not-found", "Usuario no disponible.");
  if (typeof notices === "boolean") {
    await db.collection("whatsappAutomationConfigs").doc(auth.rootId).set(
      { rootId: auth.rootId, [INTERNAL_NOTICES_FIELD]: { [userId]: notices } }, { merge: true });
    await logActivity({
      event: notices ? "WHATSAPP_AVISOS_INTERNOS_ACTIVADOS" : "WHATSAPP_AVISOS_INTERNOS_PAUSADOS",
      rootId: auth.rootId, adminId: auth.rootId, actorUid: auth.uid, actorName: actorName(auth), actorUsername: actorName(auth), actorRole: auth.role,
      referenceId: userId, referenceType: "whatsapp_automation", entityId: userId, entityType: "whatsapp_automation",
      description: `Avisos al grupo interno de ${target.name} ${notices ? "reactivados" : "pausados"}.`,
      extra: { internalNoticesEnabled: notices },
    }).catch(() => undefined);
    return { ok: true, released: 0, users: await listUserSendSwitches(auth.rootId) };
  }
  // Nested merge: only this user's switch changes.
  await db.collection("whatsappAutomationConfigs").doc(auth.rootId).set(
    { rootId: auth.rootId, [USER_SEND_FIELD]: { [userId]: enabled } }, { merge: true });
  const released = enabled ? await releaseWaitingJobs(auth.rootId) : 0;
  await logActivity({
    event: enabled ? "WHATSAPP_ENVIO_USUARIO_ACTIVADO" : "WHATSAPP_ENVIO_USUARIO_BLOQUEADO",
    rootId: auth.rootId, adminId: auth.rootId, actorUid: auth.uid, actorName: actorName(auth), actorUsername: actorName(auth), actorRole: auth.role,
    referenceId: userId, referenceType: "whatsapp_automation", entityId: userId, entityType: "whatsapp_automation",
    description: `Envio por WhatsApp ${enabled ? "activado" : "bloqueado"} para ${target.name}.`,
    extra: { enabled, released },
  }).catch(() => undefined);
  return { ok: true, released, users: await listUserSendSwitches(auth.rootId) };
});

export const getWhatsAppAutomationConfig = onCall(
  {
    cors: true,
    timeoutSeconds: 30,
    memory: "256MiB",
  },
  async (request) => {
    const auth = await getAuthContext(request);
    assertSuperAdmin(auth);

    const data =
      await readWhatsAppAutomationState(auth.rootId);

    return {
      ok: true,
      data,
      userSend: await listUserSendSwitches(auth.rootId),
      message: "Configuracion de automatizacion WhatsApp cargada.",
    };
  },
);

export const setWhatsAppAutomationEnabled = onCall(
  {
    cors: true,
    // Turning it on also queues today's skipped documents.
    timeoutSeconds: 120,
    memory: "256MiB",
  },
  async (request) => {
    const auth = await getAuthContext(request);
    assertSuperAdmin(auth);

    const enabled = request.data?.enabled;

    if (typeof enabled !== "boolean") {
      throw new HttpsError(
        "invalid-argument",
        "enabled debe ser booleano.",
      );
    }

    const configRef = db
      .collection("whatsappAutomationConfigs")
      .doc(auth.rootId);

    // Read and write in one transaction so only a real OFF -> ON change triggers the catch-up.
    const wasEnabled = await db.runTransaction(async (tx) => {
      const previous = await tx.get(configRef);
      tx.set(
        configRef,
        {
          rootId: auth.rootId,
          enabled,
          updatedBy: auth.uid,
          updatedByName: actorName(auth),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      return previous.exists && previous.get("enabled") === true;
    });

    // OFF -> ON: queue the documents of today (Mexico City) that were skipped while it was off.
    let catchUp: { queued: number; already: number; skipped: number; truncated: boolean } | null = null;
    if (enabled && !wasEnabled) {
      try {
        const { queueSameDayWhatsAppCatchUp } = await import("./whatsappAutomationTrigger");
        catchUp = await queueSameDayWhatsAppCatchUp(auth.rootId);
      } catch (error: any) {
        console.warn("[WHATSAPP AUTO] CATCHUP FALLO", error?.code || "ERROR");
      }
    }

    await logActivity({
      event: enabled
        ? "WHATSAPP_AUTOMATION_ENABLED"
        : "WHATSAPP_AUTOMATION_DISABLED",

      rootId: auth.rootId,
      adminId: auth.rootId,
      actorUid: auth.uid,
      actorName: actorName(auth),
      actorUsername: actorName(auth),
      actorRole: auth.role,

      referenceId: auth.rootId,
      referenceType: "whatsapp_automation",

      entityId: auth.rootId,
      entityType: "whatsapp_automation",

      description: enabled
        ? "Automatizacion de documentos por WhatsApp activada."
        : "Automatizacion de documentos por WhatsApp desactivada.",

      extra: {
        enabled,
        ...(catchUp ? { catchUpQueued: catchUp.queued, catchUpAlready: catchUp.already, catchUpSkipped: catchUp.skipped } : {}),
      },
    }).catch(() => undefined);

    const data =
      await readWhatsAppAutomationState(auth.rootId);

    return {
      ok: true,
      data,
      catchUp,
      message: enabled
        ? catchUp && catchUp.queued > 0
          ? `Automatizacion WhatsApp activada. Se enviarán ${catchUp.queued} documento(s) de hoy que quedaron pendientes.`
          : "Automatizacion WhatsApp activada."
        : "Automatizacion WhatsApp desactivada.",
    };
  },
);
