// Commission agents without a PAY0 user (owner decisions 2026-12-01). Internal data: a client never sees it.
const text = (value: unknown) => String(value ?? "").trim();

export const AGENTS = "commissionAgents";
export const AGENT_ACCOUNTS = "commissionAgentAccounts";
export const CLIENT_AGENTS = "clientCommissionAgents";
export const ACCOUNT_BLOCKS = "commissionAccountBlocks";

export const COMMISSION_BASES = ["SUBTOTAL", "TOTAL"] as const;
export type CommissionBase = (typeof COMMISSION_BASES)[number];

export const MAX_AGENTS_PER_CLIENT = 20;
export const MAX_ACCOUNTS_PER_AGENT = 50;

/**
 * Who may see and change a client's commission agents: the superadmin, the user who created the client, and the user that
 * creator depends on. All of the same root.
 */
export function canManageClientAgents(input: {
  actorUid: string;
  actorRole: string;
  actorRootId: string;
  client: Record<string, unknown> | null | undefined;
  creator: Record<string, unknown> | null | undefined;
}): boolean {
  const { actorUid, actorRootId, client, creator } = input;
  if (!actorUid || !client || text(client.rootId) !== actorRootId) return false;
  if (text(input.actorRole).toLowerCase() === "superadmin") return true;
  const creatorUid = text(client.createdBy);
  if (!creatorUid) return false;
  return actorUid === creatorUid || text(creator?.adminId) === actorUid;
}

/** The agreement is per client: agents charge different clients differently. Stored only; nothing is calculated yet. */
export function normalizeCommissionTerms(percent: unknown, base: unknown): { percentBps: number; base: CommissionBase } {
  const value = Number(percent);
  const percentBps = Math.round(value * 100);
  if (!Number.isFinite(value) || percentBps < 1 || percentBps > 10000 || Math.abs(value * 100 - percentBps) > 1e-7) {
    throw new Error("El porcentaje debe ser mayor que 0, máximo 100 y con hasta dos decimales.");
  }
  const chosen = text(base).toUpperCase() as CommissionBase;
  if (!COMMISSION_BASES.includes(chosen)) throw new Error("Elige si la comisión se calcula sobre el subtotal o sobre el total.");
  return { percentBps, base: chosen };
}

export function normalizeAgentName(value: unknown): string {
  const name = text(value).replace(/\s+/g, " ");
  if (name.length < 3 || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error("Escribe el nombre del comisionista (de 3 a 120 caracteres).");
  return name;
}
