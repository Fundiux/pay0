/**
 * Which queued invoice downloads run now. It must see the whole queue: taking only the first documents (Firestore
 * returns them by id) left every job after them waiting forever. Among the jobs that are due, the one that has
 * waited longest goes first, so a job that keeps being rescheduled moves behind the ones still waiting.
 */
export type QueuedInvoiceJob = { id: string; recovered: boolean; nextRunAtMs: number; inWindow: boolean };

export function selectDueInvoiceJobs<T extends QueuedInvoiceJob>(jobs: T[], nowMs: number, limits: { own: number; recovered: number }): T[] {
  let own = 0, recovered = 0;
  return jobs
    .filter((job) => !job.nextRunAtMs || job.nextRunAtMs <= nowMs)
    .sort((a, b) => a.nextRunAtMs - b.nextRunAtMs || a.id.localeCompare(b.id))
    // Separate quotas: recovered work never takes PAY0's own slots, and own work waits for IQ's operating window.
    .filter((job) => (job.recovered ? recovered++ < limits.recovered : job.inWindow && own++ < limits.own));
}
