import * as admin from "firebase-admin";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { queueAutomaticClientDelivery } from "./whatsappAutomaticDelivery";
import { buildGroupAlertText, checkClientGroupAgents, mexicoDayStartMs } from "./whatsappDeliveryDomain";
import { readInternalGroup, resolveInternalOwnerAdminId } from "./internalGroupOwner";
import { IQ_HISTORICAL_IMPORT_SOURCE } from "../iq/historicalImportGuard";

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();

const clean = (value: unknown, max = 200) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, max);

/**
 * When a client has a new solicitud, check that the client has a WhatsApp group and that Hugo, Maria and Sofia
 * are all in it. If not, Hugo reports it once per client, problem and day in the owner's internal group.
 * Returns what happened so it can be tested and logged.
 */
export async function alertIfClientGroupIncomplete(input: { rootId: string; clienteId: string; nowMs?: number; solicitudId?: string; createdBy?: string }): Promise<string> {
  const { rootId, clienteId } = input;
  const nowMs = input.nowMs ?? Date.now();
  if (!rootId || !clienteId) return "NO_CLIENT";

  const clientSnap = await db.doc(`clients/${clienteId}`).get();
  if (!clientSnap.exists || clean(clientSnap.get("rootId")) !== rootId) return "CLIENT_OUT_OF_SCOPE";

  // The notice goes to the internal group of this client's owner (its admin; an operator uses its admin's group).
  // An owner without an internal group gets no notice.
  const ownerAdminId = await resolveInternalOwnerAdminId(db, rootId, clientSnap.get("adminId"));
  if (!ownerAdminId || !(await readInternalGroup(db, rootId, ownerAdminId))) return "NO_INTERNAL_GROUP";

  const assignmentSnap = await db.doc(`clientWhatsappGroups/${rootId}__${encodeURIComponent(clienteId)}`).get();
  const groupChatId = assignmentSnap.exists && clean(assignmentSnap.get("rootId")) === rootId ? clean(assignmentSnap.get("groupChatId")) : "";

  const [bindings, chats] = await Promise.all([
    db.collection("whatsappQrConnectorBindings").where("rootId", "==", rootId).limit(50).get(),
    groupChatId
      ? db.collection("whatsappAgentChats").where("rootId", "==", rootId).where("chatId", "==", groupChatId).limit(25).get()
      : Promise.resolve({ docs: [] as FirebaseFirestore.QueryDocumentSnapshot[] }),
  ]);

  const check = checkClientGroupAgents({
    rootId,
    groupChatId,
    bindings: bindings.docs.map((doc) => ({ id: doc.id, agentId: doc.get("agentId"), state: doc.get("state"), rootId: doc.get("rootId") })),
    chats: chats.docs.map((doc) => doc.data() as Record<string, unknown>),
  });

  const clientName = clean(clientSnap.get("name") || clientSnap.get("nombre") || clientSnap.get("razonSocial"), 120);
  // Who uploaded it: a user of this same root only. Anyone else (or nobody) falls back to the generic notice.
  let userName = "";
  const creatorId = clean(input.createdBy, 300);
  if (creatorId && !/[\\/\x00-\x1f]/.test(creatorId) && check.status === "NO_GROUP_ASSIGNED") {
    const creator = await db.doc(`users/${creatorId}`).get();
    if (creator.exists && clean(creator.get("rootId") || creator.id) === rootId) userName = clean(creator.get("displayName") || creator.get("nombreUsuario") || creator.get("username"), 120);
  }
  const text = buildGroupAlertText({ clientName, check, userName });
  if (!text) return "COMPLETE";

  // One notice per client, problem and Mexico City day: the text is part of the job fingerprint, so a changed problem sends again.
  const day = mexicoDayStartMs(nowMs);
  const result = await queueAutomaticClientDelivery({
    rootId,
    sourceType: "AVISO_GRUPO_INTERNO",
    // A solicitud without a group is told at once, one notice per solicitud; the other problems stay one per client and day.
    sourceId: check.status === "NO_GROUP_ASSIGNED" && clean(input.solicitudId, 300) ? `${clienteId}:sin-grupo:${clean(input.solicitudId, 300)}` : `${clienteId}:${day}`,
    clienteId,
    clienteNombre: clientName || null,
    caption: "",
    textBody: text,
    notes: "Aviso interno: grupo de WhatsApp del cliente.",
  });
  return `${check.status}:${result}`;
}

export const alertClientGroupOnSolicitud = onDocumentCreated(
  { document: "solicitudes/{solicitudId}", region: "us-central1", retry: false, maxInstances: 1, concurrency: 1, timeoutSeconds: 120, memory: "512MiB" },
  async (event) => {
    const solicitud = event.data?.data() || {};
    // A solicitud imported or recovered from IQ is not news: nobody uploaded it, so it never raises a notice (any import mode).
    if (clean(solicitud.source) === IQ_HISTORICAL_IMPORT_SOURCE) return;
    const rootId = clean(solicitud.rootId);
    const clienteId = clean(solicitud.clienteId ?? solicitud.clientId, 300);
    try {
      await alertIfClientGroupIncomplete({ rootId, clienteId, solicitudId: event.params.solicitudId, createdBy: clean(solicitud.createdBy ?? solicitud.userId, 300) });
    } catch (error) {
      console.error("CLIENT_GROUP_ALERT_FAILED", { rootId, clienteId, message: (error instanceof Error ? error.message : String(error)).slice(0, 200) });
    }
  },
);
