import { getFunctions, httpsCallable } from "firebase/functions";
import app from "@/lib/firebase";

const functions = getFunctions(app, "us-central1");

export type CommissionBase = "SUBTOTAL" | "TOTAL";

export type CommissionAgent = {
  agentId: string;
  name: string;
  assigned: { percent: number; base: CommissionBase } | null;
  accounts: { accountKey: string; last4: string; bankName: string; holder: string }[];
};

export type CommissionAgentAction =
  | { action: "GET" }
  | { action: "SAVE_AGENT"; name: string; agentId?: string }
  | { action: "ASSIGN"; agentId: string; percent: number; base: CommissionBase }
  | { action: "UNASSIGN"; agentId: string }
  | { action: "ADD_ACCOUNT"; agentId: string; instrumentType: "CLABE" | "CARD"; instrumentNumber: string; bankName: string; bankCode?: string; beneficiaryName: string }
  | { action: "REMOVE_ACCOUNT"; agentId: string; accountKey: string };

export type CommissionSimulation = {
  truncated: boolean;
  payments: { postedAt: number; amount: number | null; lines: { agentId: string; name: string; percent: number; base: CommissionBase; baseAmount?: number; commission?: number; withoutBase?: true }[] }[];
  totals: { agentId: string; name: string; commission: number }[];
};

/** Read only: what the client's agents would have earned on its posted payments. Moves no money. */
export async function simulateClientCommissions(clientId: string): Promise<CommissionSimulation> {
  const response: any = await httpsCallable(functions, "manageClientCommissionAgents")({ clientId, action: "SIMULATE" });
  return response.data;
}

/** Every action answers with the client's updated list. */
export async function manageClientCommissionAgents(clientId: string, input: CommissionAgentAction): Promise<CommissionAgent[]> {
  const response: any = await httpsCallable(functions, "manageClientCommissionAgents")({ clientId, ...input });
  return response?.data?.agents || [];
}
