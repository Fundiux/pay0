// Stage 2, phase 1: SIMULATION of the commission a client's agents would have earned. Read only: it moves no money, creates no
// dispersion, reserves nothing and sends nothing (owner decision 2026-12-01). The base is the client's payment as recorded in its
// immutable posted snapshot; where the snapshot has no comparable base the payment is reported as "sin base", never estimated.
import { postedClientOperationBaseMinor } from "../commissionDistributions/postedClientAllocationPreview";
import type { CommissionBase } from "./domain";

export type SimulatedCommission =
  | { status: "OK"; baseMinor: number; commissionMinor: number }
  | { status: "SIN_BASE" };

/** Percentage in basis points of the base, rounded to the nearest cent. Integer arithmetic only. */
export function simulateAgentCommission(snapshot: unknown, base: CommissionBase, percentBps: number): SimulatedCommission {
  const baseMinor = postedClientOperationBaseMinor(snapshot, base);
  if (baseMinor === null || !Number.isSafeInteger(percentBps) || percentBps < 1 || percentBps > 10000) return { status: "SIN_BASE" };
  return { status: "OK", baseMinor, commissionMinor: Math.round((baseMinor * percentBps) / 10000) };
}
