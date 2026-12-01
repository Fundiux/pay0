/**
 * Which queued invoice downloads run now. It must see the whole queue: taking only the first documents (Firestore
 * returns them by id) left every job after them waiting forever. Among the jobs that are due, the one that has
 * waited longest goes first, so a job that keeps being rescheduled moves behind the ones still waiting.
 */
import { takeEvenly } from "./recoveredInvoiceQueue";

export type QueuedInvoiceJob = { id: string; recovered: boolean; nextRunAtMs: number; inWindow: boolean; lane?: string };

export function selectDueInvoiceJobs<T extends QueuedInvoiceJob>(jobs: T[], nowMs: number, limits: { own: number; recovered: number }): T[] {
  const due = jobs
    .filter((job) => !job.nextRunAtMs || job.nextRunAtMs <= nowMs)
    .sort((a, b) => a.nextRunAtMs - b.nextRunAtMs || a.id.localeCompare(b.id));
  // Separate quotas: recovered work never takes PAY0's own slots, and own work waits for IQ's operating window.
  // Recovered turns are shared evenly between IQ users, so one user's backlog does not hold back another's.
  return [
    ...due.filter((job) => !job.recovered && job.inWindow).slice(0, limits.own),
    ...takeEvenly(due.filter((job) => job.recovered), (job) => job.lane || "", limits.recovered),
  ];
}
