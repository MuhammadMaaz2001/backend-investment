import type { prisma } from "../lib/prisma";
import { firstUncoveredDay, nextCadenceEndOnOrAfter } from "../payouts/cadence";

/**
 * The one thing the investor read model takes from the profit periods: WHEN they end and whether each is ready (published, fully applied, no reversal
 * waiting) - never a rate, a result, a split or a credit. It exists so that a payout which cannot be built until a period is published is not promised
 * before that period can even have ended (an early exit's final payout for the days up to the exit date waits for the period that closes the quarter).
 */

type Db = typeof prisma;

export interface PeriodDates {
  start: Date;
  end: Date;
  /** Published, fully applied and with no reversal waiting for a decision: the payout builder may count it. */
  ready: boolean;
}

/**
 * The end date of the profit period the days `from`..`through` are waiting on, or null when every one of them is already covered by a ready period.
 * A period that exists but is not ready ends where it ends; where no period exists at all for some of the days, it will be the calendar quarter that
 * `through` falls in. With several, it is the last of them (the payout needs them all).
 */
export function awaitedPeriodEnd(periods: PeriodDates[], from: Date, through: Date): Date | null {
  if (from.getTime() > through.getTime()) return null;
  const relevant = periods.filter((p) => p.end.getTime() >= from.getTime() && p.start.getTime() <= through.getTime());
  if (firstUncoveredDay(relevant.filter((p) => p.ready), from, through) === null) return null;

  const ends = relevant.filter((p) => !p.ready).map((p) => p.end.getTime());
  if (firstUncoveredDay(relevant, from, through) !== null) ends.push(nextCadenceEndOnOrAfter("quarterly", through).getTime());
  return new Date(Math.max(...ends));
}

/** Every live profit period of the given packages, by package, as dates and readiness only. */
export async function loadPeriodDates(db: Db, packageIds: string[]): Promise<Map<string, PeriodDates[]>> {
  const out = new Map<string, PeriodDates[]>();
  if (packageIds.length === 0) return out;
  const rows = await db.profitPeriod.findMany({
    where: { packageId: { in: packageIds }, status: { not: "reversed" } },
    select: { packageId: true, periodStart: true, periodEnd: true, status: true, accrualCompletedAt: true, reversalApprovalRequestId: true },
  });
  const reversalIds = rows.map((r) => r.reversalApprovalRequestId).filter((v): v is string => Boolean(v));
  const waiting = new Set(reversalIds.length === 0 ? [] : (await db.approvalRequest.findMany({ where: { id: { in: reversalIds }, status: "pending" }, select: { id: true } })).map((r) => r.id));
  for (const r of rows) {
    const list = out.get(r.packageId) ?? [];
    list.push({ start: r.periodStart, end: r.periodEnd, ready: r.status === "published" && r.accrualCompletedAt !== null && !(r.reversalApprovalRequestId && waiting.has(r.reversalApprovalRequestId)) });
    out.set(r.packageId, list);
  }
  return out;
}
