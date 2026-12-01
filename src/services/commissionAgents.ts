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

/** Every action answers with the client's updated list. */
export async function manageClientCommissionAgents(clientId: string, input: CommissionAgentAction): Promise<CommissionAgent[]> {
  const response: any = await httpsCallable(functions, "manageClientCommissionAgents")({ clientId, ...input });
  return response?.data?.agents || [];
}
