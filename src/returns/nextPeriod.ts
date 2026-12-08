import { prisma } from "../lib/prisma";
import { NotFoundError } from "../errors/AppError";
import { findOverlappingPeriod, periodHasEnded } from "./periods";
import { loadScope, SCOPE_STATUSES } from "./preview";
import { fullDate, isoDate, settleRejectedPeriods, todayUtc } from "./periodCommon";

// The suggested next profit period of a package, so an admin does not work the dates out by hand. It starts the
// day after the package's latest published or waiting period (or, with none, on the earliest start date of an
// investment the periods reach) and runs to the latest calendar quarter end that has passed. Read-only.
// The dates are judged by the rules the raise is (periodBlockers in periods.ts): the period has ended, overlaps no
// live period, and some investment earned in it - so a suggestion marked ready is never refused for its dates.

const DAY_MS = 86_400_000;
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);

/** The last day of the calendar quarter `d` falls in. */
export function quarterEndOf(d: Date): Date {
  const q = Math.floor(d.getUTCMonth() / 3);
  return new Date(Date.UTC(d.getUTCFullYear(), q * 3 + 3, 0));
}

/** The latest quarter end strictly before `today`: the day before today's quarter began. */
export function latestPassedQuarterEnd(today: Date): Date {
  const q = Math.floor(today.getUTCMonth() / 3);
  return new Date(Date.UTC(today.getUTCFullYear(), q * 3, 0));
}

const quarterName = (d: Date) => `Q${Math.floor(d.getUTCMonth() / 3) + 1}`;

/** "Q3 2026" for a window inside one quarter; "Q2–Q3 2026" or "Q4 2025 – Q1 2026" for one spanning several. */
export function windowLabel(first: Date, last: Date): string {
  const [qa, qb, ya, yb] = [quarterName(first), quarterName(last), first.getUTCFullYear(), last.getUTCFullYear()];
  if (ya === yb) return qa === qb ? `${qa} ${ya}` : `${qa}–${qb} ${ya}`;
  return `${qa} ${ya} – ${qb} ${yb}`;
}

export interface NextPeriodReason {
  code: "no_active_investment" | "period_not_ended" | "period_overlap";
  message: string;
}

export async function suggestNextPeriod(packageId: string) {
  const pkg = await prisma.package.findUnique({ where: { id: packageId }, select: { id: true } });
  if (!pkg) throw new NotFoundError("Package");
  await settleRejectedPeriods(prisma);
  return assessNextPeriod(packageId);
}

/** The ids of the package's periods still marked waiting whose request was turned down or taken back: settleRejectedPeriods
 * would make them drafts again, so a read that does not settle treats them as drafts. */
async function turnedDownPeriodIds(packageId: string): Promise<string[]> {
  const waiting = await prisma.profitPeriod.findMany({ where: { packageId, status: "pending_approval", approvalRequestId: { not: null } }, select: { id: true, approvalRequestId: true } });
  if (waiting.length === 0) return [];
  const closed = await prisma.approvalRequest.findMany({ where: { id: { in: waiting.map((p) => p.approvalRequestId!) }, status: { in: ["rejected", "withdrawn"] } }, select: { id: true } });
  const closedIds = new Set(closed.map((r) => r.id));
  return waiting.filter((p) => closedIds.has(p.approvalRequestId!)).map((p) => p.id);
}

/** The suggestion without settling anything first (so a read-only caller, the dashboard, may use it): the same answer
 * suggestNextPeriod gives after settling, because a turned-down period counts as the draft it is about to become. */
export async function assessNextPeriod(packageId: string) {
  const today = todayUtc();

  const turnedDown = await turnedDownPeriodIds(packageId);
  const previous = await prisma.profitPeriod.findFirst({
    where: { packageId, status: { in: ["published", "pending_approval"] }, ...(turnedDown.length > 0 ? { id: { notIn: turnedDown } } : {}) },
    orderBy: { periodEnd: "desc" },
  });
  const previousPeriod = previous ? { id: previous.id, periodStart: isoDate(previous.periodStart), periodEnd: isoDate(previous.periodEnd), status: previous.status } : null;

  let firstDay: Date | null = previous ? addDays(previous.periodEnd, 1) : null;
  if (!firstDay) {
    const earliest = await prisma.investment.findFirst({
      where: { packageId, status: { in: [...SCOPE_STATUSES] }, startDate: { not: null }, maturityDate: { not: null } },
      orderBy: { startDate: "asc" },
      select: { startDate: true },
    });
    firstDay = earliest?.startDate ?? null;
  }

  const notReady = (reason: NextPeriodReason, window: { lastDay: Date; label: string } | null, nextQuarterEnd: Date | null) => ({
    packageId,
    ready: false as const,
    firstDay: firstDay ? isoDate(firstDay) : null,
    lastDay: window ? isoDate(window.lastDay) : null,
    label: window?.label ?? null,
    previousPeriod,
    reason,
    nextQuarterEnd: nextQuarterEnd ? isoDate(nextQuarterEnd) : null,
  });

  if (!firstDay) {
    return notReady({ code: "no_active_investment", message: "No investment of this package has been activated yet, so there is no profit period to enter." }, null, quarterEndOf(today));
  }
  // An investment earns from its start date up to, not including, its maturity date (loadScope's rule).
  const stillEarning = await prisma.investment.count({ where: { packageId, status: { in: [...SCOPE_STATUSES] }, startDate: { not: null }, maturityDate: { gt: firstDay } } });
  if (stillEarning === 0) {
    return notReady(
      { code: "no_active_investment", message: `No investment of this package has earned anything since ${fullDate(addDays(firstDay, -1))}, so there is no profit period to enter.` },
      null,
      quarterEndOf(today),
    );
  }

  // The latest quarter end before today, so the raise's period_not_ended rule always passes (periodHasEnded).
  const lastPassed = latestPassedQuarterEnd(today);
  if (lastPassed < firstDay || !periodHasEnded(lastPassed)) {
    const quarterEnd = quarterEndOf(firstDay);
    return notReady(
      {
        code: "period_not_ended",
        message: `The next period starts on ${fullDate(firstDay)}, and no quarter has ended since then. It can be entered from the day after the quarter ends on ${fullDate(quarterEnd)}.`,
      },
      null,
      quarterEnd,
    );
  }

  const window = { lastDay: lastPassed, label: windowLabel(firstDay, lastPassed) };
  const clash = await findOverlappingPeriod(prisma, packageId, firstDay, lastPassed);
  if (clash) {
    return notReady(
      {
        code: "period_overlap",
        message: `A draft period from ${fullDate(clash.periodStart)} to ${fullDate(clash.periodEnd)} already covers some of these dates. Open that draft, or delete it, instead of entering a new period.`,
      },
      window,
      null,
    );
  }
  const scope = await loadScope(prisma, { packageId, periodStart: firstDay, periodEnd: lastPassed });
  if (scope.length === 0) {
    return notReady(
      {
        code: "no_active_investment",
        message: `No investment of this package was active between ${fullDate(firstDay)} and ${fullDate(lastPassed)}, so there is nothing to publish for those days.`,
      },
      window,
      quarterEndOf(today),
    );
  }

  return {
    packageId,
    ready: true as const,
    firstDay: isoDate(firstDay),
    lastDay: isoDate(lastPassed),
    label: window.label,
    previousPeriod,
    reason: null,
    nextQuarterEnd: null,
  };
}
