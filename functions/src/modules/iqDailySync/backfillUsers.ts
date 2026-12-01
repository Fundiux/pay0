import { resolveIqPay0Identity } from "../iq/iqPay0Identity";
import { P4_PLAN_GROUPS } from "../iqHistoricalImport/planner";

/**
 * The historical backfill per user (owner request 2026-11-30). Each user is the PAY0 owner of one IQ group and keeps its
 * own month: switching a user off freezes that month, and switching it on resumes from there. Users on the same month run
 * together; one that is behind catches up alone. Pure.
 */
const text = (value: unknown) => String(value ?? "").trim();
const object = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** The name a person sees for the owner of an IQ group. */
export function backfillUserName(groupId: string): string {
  const group = P4_PLAN_GROUPS[groupId];
  return (group && resolveIqPay0Identity({ canonicalIqGroupId: groupId, canonicalIqProfileId: group.canonicalIqProfileId })?.pay0UserLabel) || "Usuario sin nombre";
}

export const disabledBackfillGroups = (config: Record<string, unknown>): string[] => (Array.isArray(config.disabledGroups) ? config.disabledGroups.map(text).filter(Boolean) : []);

/** Each group's own month. A group without one yet is on the month the backfill had reached before users were separate. */
export function backfillGroupCursors(config: Record<string, unknown>, groupIds: readonly string[], startMonth: string): Record<string, string> {
  const saved = object(config.groupCursors), shared = text(config.cursorMonth) || text(config.startMonth) || startMonth;
  return Object.fromEntries(groupIds.map((id) => [id, text(saved[id]) || shared]));
}

export type BackfillStep =
  | { kind: "RUN"; month: string; groupIds: string[] }
  | { kind: "DONE" }
  | { kind: "WAITING_USERS" };

/** What runs next: the earliest month among the users that are on, with every one of them that is on that month. */
export function nextBackfillStep(input: { cursors: Record<string, string>; disabled: readonly string[]; hasMonth: (month: string) => boolean }): BackfillStep {
  const pending = Object.entries(input.cursors).filter(([, month]) => input.hasMonth(month));
  if (!pending.length) return { kind: "DONE" };
  const active = pending.filter(([id]) => !input.disabled.includes(id));
  if (!active.length) return { kind: "WAITING_USERS" };
  const month = active.map(([, value]) => value).sort()[0];
  return { kind: "RUN", month, groupIds: active.filter(([, value]) => value === month).map(([id]) => id) };
}
