import { methodAccountRef, normalizeIqName } from "./iqCatalogDomain";

/**
 * One person in one client is one beneficiary, whatever number of accounts they have. The name is compared the way
 * IQ names are (accents, spaces, case). Pure, so the same rule drives new accounts and the one-time repair.
 */
export type GroupBeneficiary = { id: string; clientId: string; nombre: string; number?: number | null; createdMs?: number | null; rfc?: string | null; curp?: string | null; active?: boolean };
export type GroupMethod = { id: string; beneficiaryId: string; clabe?: unknown; cardNumber?: unknown; last4?: string; bankName?: string; active?: boolean };

export const beneficiaryNameKey = (nombre: unknown) => normalizeIqName(nombre);

/** The oldest beneficiary wins: lowest folio number, then earliest creation, then id. */
export function pickTargetBeneficiary<T extends GroupBeneficiary>(candidates: T[]): T | null {
  const order = (b: T) => [Number(b.number) > 0 ? Number(b.number) : Number.MAX_SAFE_INTEGER, Number(b.createdMs) > 0 ? Number(b.createdMs) : Number.MAX_SAFE_INTEGER, b.id] as const;
  return [...candidates].sort((a, b) => { const x = order(a), y = order(b); return x[0] - y[0] || x[1] - y[1] || (x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0); })[0] ?? null;
}

export type MergeGroup = {
  clientId: string; name: string; target: string; switchOff: string[];
  moves: Array<{ methodId: string; from: string; last4: string; bankName: string }>;
  review: null | "RFC_O_CURP_DISTINTOS" | "CUENTA_DUPLICADA";
};

const idOf = (value: unknown) => String(value ?? "").trim().toUpperCase();

export function planBeneficiaryMerge(beneficiaries: GroupBeneficiary[], methods: GroupMethod[]): MergeGroup[] {
  const groups = new Map<string, GroupBeneficiary[]>();
  for (const b of beneficiaries) {
    if (b.active === false || !b.clientId) continue;
    const key = `${b.clientId}|${beneficiaryNameKey(b.nombre)}`;
    if (!beneficiaryNameKey(b.nombre)) continue;
    groups.set(key, [...(groups.get(key) ?? []), b]);
  }
  const byBeneficiary = new Map<string, GroupMethod[]>();
  for (const m of methods) if (m.active !== false) byBeneficiary.set(m.beneficiaryId, [...(byBeneficiary.get(m.beneficiaryId) ?? []), m]);
  const plan: MergeGroup[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const target = pickTargetBeneficiary(members)!;
    const others = members.filter(b => b.id !== target.id);
    const rfcs = new Set(members.map(b => idOf(b.rfc)).filter(Boolean)), curps = new Set(members.map(b => idOf(b.curp)).filter(Boolean));
    const taken = new Set((byBeneficiary.get(target.id) ?? []).map(m => methodAccountRef(m as Record<string, unknown>)?.key ?? m.id));
    const moves: MergeGroup["moves"] = []; let duplicate = false;
    for (const other of others) for (const m of byBeneficiary.get(other.id) ?? []) {
      const key = methodAccountRef(m as Record<string, unknown>)?.key ?? m.id;
      if (taken.has(key)) duplicate = true;
      taken.add(key);
      moves.push({ methodId: m.id, from: other.id, last4: m.last4 || String(m.clabe || m.cardNumber || "").slice(-4), bankName: m.bankName || "" });
    }
    plan.push({ clientId: target.clientId, name: target.nombre, target: target.id, switchOff: others.map(b => b.id), moves,
      review: rfcs.size > 1 || curps.size > 1 ? "RFC_O_CURP_DISTINTOS" : duplicate ? "CUENTA_DUPLICADA" : null });
  }
  return plan;
}
