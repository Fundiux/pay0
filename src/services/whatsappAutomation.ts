import { getFunctions, httpsCallable } from "firebase/functions";
import app from "@/lib/firebase";

const functions = getFunctions(app, "us-central1");

export type WhatsAppAutomationState = {
  enabled: boolean;
  configured: boolean;
  effectiveReady: boolean;
  withinSendingHours?: boolean;
  /** Set while Hugo is not sending during his hours; null otherwise. */
  deliveryAlert?: { heartbeatMissing: boolean; unclaimedCount: number; oldestUnclaimedMinutes: number } | null;

  connector: {
    id: string;
    status: string;
    rawStatus: string;
    connected: boolean;
    heartbeatFresh: boolean;
    heartbeatAgeSeconds: number | null;
    lastHeartbeatAt: string | null;
    phoneLabel: string | null;
    authClientId: string | null;
    chatsCount: number;
    sendEnabled: boolean;
    lastChatsSyncedAt: string | null;
    lastSeenAt: string | null;
    error: string | null;
  };

  updatedAt: string | null;
  updatedBy: string | null;
};

type WhatsAppAutomationCallableResult = {
  ok: boolean;
  data: WhatsAppAutomationState;
  message: string;
};

export async function getWhatsAppAutomationConfig(): Promise<{
  data: WhatsAppAutomationState;
  message: string;
}> {
  const callable = httpsCallable<
    Record<string, never>,
    WhatsAppAutomationCallableResult
  >(
    functions,
    "getWhatsAppAutomationConfig",
  );

  const result = await callable({});

  if (!result.data?.data) {
    throw new Error(
      result.data?.message ||
        "No se pudo cargar la automatizacion WhatsApp.",
    );
  }

  return {
    data: result.data.data,
    message: result.data.message || "",
  };
}

export async function setWhatsAppAutomationEnabled(
  enabled: boolean,
): Promise<{
  data: WhatsAppAutomationState;
  message: string;
}> {
  const callable = httpsCallable<
    { enabled: boolean },
    WhatsAppAutomationCallableResult
  >(
    functions,
    "setWhatsAppAutomationEnabled",
  );

  const result = await callable({ enabled });

  if (!result.data?.data) {
    throw new Error(
      result.data?.message ||
        "No se pudo actualizar la automatizacion WhatsApp.",
    );
  }

  return {
    data: result.data.data,
    message: result.data.message || "",
  };
}

export type WhatsAppUserSendSwitch = { userId: string; name: string; enabled: boolean; receiptsAlwaysBlocked: boolean; waiting: number; hasInternalGroup?: boolean; internalNoticesEnabled?: boolean; rules?: WhatsAppUserSendRules };

export type WhatsAppSendType = "FACTURA" | "COMPROBANTE" | "COTIZACION" | "CONSTANCIA_LINK";
export type WhatsAppUserSendRules = { types: "ALL" | WhatsAppSendType[]; clients: "ALL" | string[] };
export type WhatsAppUserClient = { clientId: string; name: string; number: string };

export async function listWhatsAppUserSendSwitches(): Promise<WhatsAppUserSendSwitch[]> {
  const result = await httpsCallable<Record<string, never>, { userSend?: WhatsAppUserSendSwitch[] }>(functions, "getWhatsAppAutomationConfig")({});
  return result.data?.userSend || [];
}

export async function setWhatsAppUserSendEnabled(userId: string, enabled: boolean): Promise<WhatsAppUserSendSwitch[]> {
  const result = await httpsCallable<{ userId: string; enabled: boolean }, { users: WhatsAppUserSendSwitch[] }>(functions, "setWhatsAppUserSendEnabled")({ userId, enabled });
  return result.data.users;
}

export async function setWhatsAppInternalNoticesEnabled(userId: string, internalNoticesEnabled: boolean): Promise<WhatsAppUserSendSwitch[]> {
  const result = await httpsCallable<{ userId: string; internalNoticesEnabled: boolean }, { users: WhatsAppUserSendSwitch[] }>(functions, "setWhatsAppUserSendEnabled")({ userId, internalNoticesEnabled });
  return result.data.users;
}

export async function listWhatsAppUserClients(userId: string): Promise<WhatsAppUserClient[]> {
  const result = await httpsCallable<{ clientsOfUserId: string }, { clients?: WhatsAppUserClient[] }>(functions, "getWhatsAppAutomationConfig")({ clientsOfUserId: userId });
  return result.data?.clients || [];
}

export async function setWhatsAppUserSendRules(userId: string, rules: WhatsAppUserSendRules): Promise<{ users: WhatsAppUserSendSwitch[]; released: number }> {
  const result = await httpsCallable<{ userId: string; rules: WhatsAppUserSendRules }, { users: WhatsAppUserSendSwitch[]; released: number }>(functions, "setWhatsAppUserSendEnabled")({ userId, rules });
  return { users: result.data.users, released: result.data.released };
}
