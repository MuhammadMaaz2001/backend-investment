import { createHash } from "node:crypto";
import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { PACKAGE_PERFORMANCE_MIN_PARTIAL_YEAR_DAYS } from "../../config/constants";
import { firstUncoveredDay, isoDay } from "../../payouts/cadence";
import { dayNumber } from "../../returns/calc";
import { longDate } from "../../statements/document";

/**
 * ONE package's historical performance for ONE calendar year: the average annual return actually credited to its investors, weighted by
 * capital and days. The same function serves the admin's preview, the raise and the approval (which must reach the same inputs, by hash).
 *
 *   figure = credited over the year's days / (capital x days / 365) x 100, rounded half-up to one decimal.
 *
 * What counts: every distribution of the package that is not reversed (accrued or paid), for the days of it that fall in the year. A distribution
 * earns on `daysActive` consecutive days from the later of its period's start and its investment's start; a period that runs across 31 December is
 * shared between the two years by those days. The investment's tenure does not matter (a Multi-Asset Fund has one figure across tenures).
 *
 * When a year can have a figure: it has ended; every day from its first day (1 January, or the package's first earning day in its first year) to
 * 31 December lies in a published, fully applied profit period with no reversal waiting; a partial first year has at least 90 days; at least the
 * minimum number of distinct investors were credited; and it is not a loss. Anything that stops it is a blocker `{code, message}`.
 *
 * Nothing here is ever shown to an investor but the rounded figure and the year's dates.
 */

type Db = Prisma.TransactionClient | typeof prisma;
const ZERO = new Prisma.Decimal(0);

/** The statuses of an investment that has earned at some point (as the statements read them). */
const EARNING_STATUSES = ["active", "matured", "withdrawn"] as const;

export interface PerformanceBlocker {
  code: string;
  message: string;
}

export interface YearWindow {
  year: number;
  from: Date;
  to: Date;
  partial: boolean;
}

export interface YearFigure {
  averageAnnualReturnPct: Prisma.Decimal;
  investorCount: number;
  capitalDays: Prisma.Decimal;
  creditedTotal: Prisma.Decimal;
  rangeMinPct: Prisma.Decimal;
  rangeMaxPct: Prisma.Decimal;
  inputsHash: string;
}

export interface YearAssessment {
  window: YearWindow;
  /** Null when there is nothing to average (no capital-days in the year). */
  figure: YearFigure | null;
  blockers: PerformanceBlocker[];
}

const day = (n: number) => new Date(n * 86_400_000);
const yearStart = (year: number) => new Date(Date.UTC(year, 0, 1));
const yearEnd = (year: number) => new Date(Date.UTC(year, 11, 31));

/** "2025", or "From 14 March 2025" for a partial first year: what an investor reads beside the figure. */
export const yearLabel = (w: Pick<YearWindow, "year" | "from" | "partial">) => (w.partial ? `From ${longDate(w.from)}` : String(w.year));

/** The package's first earning day: the earliest start date of an investment that has earned. Null when none has. */
export async function firstEarningDay(db: Db, packageId: string): Promise<Date | null> {
  const first = await db.investment.aggregate({ where: { packageId, status: { in: [...EARNING_STATUSES] }, startDate: { not: null } }, _min: { startDate: true } });
  return first._min.startDate ?? null;
}

/** The year's window: 1 January to 31 December, or from the first earning day in the package's first year. */
export function windowOf(year: number, firstDay: Date | null): YearWindow {
  const start = yearStart(year);
  const from = firstDay && dayNumber(firstDay) > dayNumber(start) && firstDay.getUTCFullYear() === year ? new Date(Date.UTC(year, firstDay.getUTCMonth(), firstDay.getUTCDate())) : start;
  return { year, from, to: yearEnd(year), partial: from.getTime() !== start.getTime() };
}

/** The years an admin may look at: from the package's first earning year to the last year that has ended. */
export function candidateYears(firstDay: Date | null, now: Date): number[] {
  if (!firstDay) return [];
  const out: number[] = [];
  for (let y = now.getUTCFullYear() - 1; y >= firstDay.getUTCFullYear(); y -= 1) out.push(y);
  return out;
}

/** Whether every day of the window is in a ready period (published, fully applied, no reversal waiting), else what stops it. */
async function coverageBlockers(db: Db, packageId: string, w: YearWindow): Promise<PerformanceBlocker[]> {
  const rows = await db.profitPeriod.findMany({
    where: { packageId, status: { not: "reversed" }, periodStart: { lte: w.to }, periodEnd: { gte: w.from } },
    select: { periodStart: true, periodEnd: true, status: true, accrualCompletedAt: true, reversalApprovalRequestId: true },
    orderBy: { periodStart: "asc" },
  });
  const reversalIds = rows.map((r) => r.reversalApprovalRequestId).filter((v): v is string => Boolean(v));
  const waiting = new Set(reversalIds.length === 0 ? [] : (await db.approvalRequest.findMany({ where: { id: { in: reversalIds }, status: "pending" }, select: { id: true } })).map((r) => r.id));
  const out: PerformanceBlocker[] = [];
  const ready: { start: Date; end: Date }[] = [];
  for (const r of rows) {
    const label = `${longDate(r.periodStart)} to ${longDate(r.periodEnd)}`;
    if (r.status !== "published") out.push({ code: "period_not_published", message: `The profit period ${label} has not been published yet.` });
    else if (!r.accrualCompletedAt) out.push({ code: "period_not_applied", message: `The profit period ${label} is still being applied to the investments.` });
    else if (r.reversalApprovalRequestId && waiting.has(r.reversalApprovalRequestId)) out.push({ code: "period_reversal_waiting", message: `The profit period ${label} has a reversal waiting for a decision.` });
    else ready.push({ start: r.periodStart, end: r.periodEnd });
  }
  const gap = firstUncoveredDay(rows.map((r) => ({ start: r.periodStart, end: r.periodEnd })), w.from, w.to);
  if (gap) out.push({ code: "days_not_covered", message: `No profit period covers ${longDate(gap)} yet. Every day from ${longDate(w.from)} to ${longDate(w.to)} must be in a published period.` });
  return out;
}

/** The distributions that count for the window, with what the figure needs from each. */
async function loadCredits(db: Db, packageId: string, w: YearWindow) {
  return db.distribution.findMany({
    where: { status: { in: ["accrued", "paid"] }, daysActive: { gt: 0 }, profitPeriod: { packageId, status: "published", periodStart: { lte: w.to }, periodEnd: { gte: w.from } } },
    select: {
      id: true,
      profitPeriodId: true,
      daysActive: true,
      capitalBase: true,
      creditedAmount: true,
      roiMinAnnual: true,
      roiMaxAnnual: true,
      investment: { select: { investorId: true, startDate: true } },
      profitPeriod: { select: { periodStart: true, periodEnd: true } },
    },
    orderBy: { id: "asc" },
  });
}

/**
 * The figure and the blockers for one year. `minInvestors` is the setting in force. Reads only. The inputs hash is SHA-256 over the window and
 * every distribution read (its id, period, days, capital, credit, signed range, investor and start date), never over anything that changes when
 * a credit is merely paid out, so it differs only when what the figure is made of differs.
 */
export async function assessYear(db: Db, packageId: string, year: number, minInvestors: number, now: Date = new Date()): Promise<YearAssessment> {
  const firstDay = await firstEarningDay(db, packageId);
  const w = windowOf(year, firstDay);
  const blockers: PerformanceBlocker[] = [];
  if (year >= now.getUTCFullYear()) blockers.push({ code: "year_not_ended", message: `${year} has not ended yet. A year's figure can only be made once the year is over.` });
  if (!firstDay || firstDay.getUTCFullYear() > year) {
    blockers.push({ code: "no_earning_days", message: `No investment in this package was earning in ${year}.` });
    return { window: w, figure: null, blockers };
  }
  const days = dayNumber(w.to) - dayNumber(w.from) + 1;
  if (w.partial && days < PACKAGE_PERFORMANCE_MIN_PARTIAL_YEAR_DAYS) {
    blockers.push({ code: "partial_year_too_short", message: `The package started earning on ${longDate(w.from)}, so ${year} has only ${days} days. A first year needs at least ${PACKAGE_PERFORMANCE_MIN_PARTIAL_YEAR_DAYS}.` });
  }
  blockers.push(...(await coverageBlockers(db, packageId, w)));

  const credits = await loadCredits(db, packageId, w);
  const from = dayNumber(w.from);
  const to = dayNumber(w.to);
  let credited = ZERO;
  let capitalDays = ZERO;
  let rangeMin: Prisma.Decimal | null = null;
  let rangeMax: Prisma.Decimal | null = null;
  const investors = new Set<string>();
  const hash = createHash("sha256").update(`${packageId}|${year}|${isoDay(w.from)}|${isoDay(w.to)}\n`);
  for (const c of credits) {
    // The days it earned: daysActive consecutive days from the later of the period's start and the investment's start.
    const firstEarned = Math.max(dayNumber(c.profitPeriod.periodStart), c.investment.startDate ? dayNumber(c.investment.startDate) : dayNumber(c.profitPeriod.periodStart));
    const lastEarned = firstEarned + c.daysActive - 1;
    const inYear = Math.min(lastEarned, to) - Math.max(firstEarned, from) + 1;
    if (inYear <= 0) continue;
    hash.update(
      [c.id, c.profitPeriodId, isoDay(day(firstEarned)), c.daysActive, c.capitalBase.toFixed(2), c.creditedAmount.toFixed(2), c.roiMinAnnual.toFixed(2), c.roiMaxAnnual.toFixed(2), c.investment.investorId, inYear].join("|") + "\n",
    );
    credited = credited.plus(c.creditedAmount.times(inYear).dividedBy(c.daysActive));
    capitalDays = capitalDays.plus(c.capitalBase.times(inYear));
    investors.add(c.investment.investorId);
    // The range each counted credit was made within: the investment's signed range, as the accrual applied it.
    rangeMin = rangeMin === null || c.roiMinAnnual.lt(rangeMin) ? c.roiMinAnnual : rangeMin;
    rangeMax = rangeMax === null || c.roiMaxAnnual.gt(rangeMax) ? c.roiMaxAnnual : rangeMax;
  }

  if (investors.size < minInvestors) {
    blockers.push({ code: "too_few_investors", message: `${investors.size} investor${investors.size === 1 ? " was" : "s were"} credited in ${year}. At least ${minInvestors} are needed before a figure can be shown.` });
  }
  if (capitalDays.isZero() || rangeMin === null || rangeMax === null) {
    if (!blockers.some((b) => b.code === "too_few_investors")) blockers.push({ code: "nothing_credited", message: `Nothing was credited to investors in this package in ${year}.` });
    return { window: w, figure: null, blockers };
  }
  const average = credited.times(365).times(100).dividedBy(capitalDays).toDecimalPlaces(1, Prisma.Decimal.ROUND_HALF_UP);
  if (average.lt(0)) blockers.push({ code: "loss", message: `Investors in this package were not credited a positive return in ${year}, so no figure is shown.` });
  const low = rangeMin.toDecimalPlaces(1, Prisma.Decimal.ROUND_HALF_UP);
  const high = rangeMax.toDecimalPlaces(1, Prisma.Decimal.ROUND_HALF_UP);
  if (average.lt(low) || average.gt(high)) {
    blockers.push({ code: "outside_range", message: `The average (${average.toFixed(1)}%) is outside the signed ranges of the investments counted (${low.toFixed(1)}% to ${high.toFixed(1)}%). Check the profit periods of ${year}.` });
  }
  return {
    window: w,
    figure: {
      averageAnnualReturnPct: average,
      investorCount: investors.size,
      capitalDays,
      creditedTotal: credited.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
      rangeMinPct: rangeMin,
      rangeMaxPct: rangeMax,
      inputsHash: hash.digest("hex"),
    },
    blockers,
  };
}

export { yearStart, yearEnd };
