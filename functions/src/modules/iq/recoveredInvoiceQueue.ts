/**
 * Invoices of solicitudes recovered from IQ (diagnosis 2026-11-30). Pure rules.
 *  - Every pending one is queued directly, shared evenly between the IQ users, instead of waiting for the rolling scan
 *    of all solicitudes to reach it.
 *  - When IQ answers that the solicitud has no invoice, it is asked once a day, and after several days it goes to
 *    review instead of taking a turn every half hour for ever.
 */
export const RECOVERED_QUEUE_PER_RUN = 100;
export const NO_INVOICE_RETRY_MS = 24 * 60 * 60 * 1000;
export const NO_INVOICE_MAX_ANSWERS = 7;
export const NO_INVOICE_REVIEW_STATUS = "REVIEW_NO_INVOICE";

export const isNoInvoiceAnswer = (error: unknown): boolean => /la solicitud no tiene factura/i.test(String(error ?? ""));

export function noInvoiceDecision(previousAnswers: number, nowMs: number): { answers: number; review: boolean; nextRunAtMs: number | null } {
  const answers = Math.max(0, Math.floor(previousAnswers) || 0) + 1, review = answers >= NO_INVOICE_MAX_ANSWERS;
  return { answers, review, nextRunAtMs: review ? null : nowMs + NO_INVOICE_RETRY_MS };
}

/** Takes up to `limit` items, one per key in turn, keeping each key's own order. */
export function takeEvenly<T>(items: T[], keyOf: (item: T) => string, limit: number): T[] {
  const lanes = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item), lane = lanes.get(key);
    if (lane) lane.push(item); else lanes.set(key, [item]);
  }
  const queues = [...lanes.keys()].sort().map((key) => lanes.get(key)!), out: T[] = [];
  for (let turn = 0; out.length < limit && queues.some((queue) => turn < queue.length); turn++) {
    for (const queue of queues) if (turn < queue.length && out.length < limit) out.push(queue[turn]);
  }
  return out;
}
