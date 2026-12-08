import { Prisma } from "../generated/prisma/client";
import type { PayoutFrequency, PayoutStatus } from "../generated/prisma/client";
import { addDays, nextCadenceEndOnOrAfter, startOfUtcDay } from "../payouts/cadence";
import { dayNumber } from "../returns/calc";

/**
 * What an investor may be told about the payouts of one investment, as pure functions: no database, no clock (the
 * caller passes "today"), nothing read from a distribution. Everything here is worked out from the range frozen at
 * signing, the principal, the dates and the calendar - plus, passed in, the END DATES of the profit periods a payout
 * still waits on and nothing else about them - so none of it can reveal what a period earned, how profit was split, or
 * what the company topped up.
 *
 *  - A RANGE is principal x the annual range x days / 365 (actual/365, a day counts as in returns/calc.ts), rounded
 *    OUTWARD to whole dollars (the minimum down, the maximum up). It is an estimate: a payout that covers several profit
 *    periods is the sum of figures each rounded to the cent, so when the exact range is a whole dollar it can sit a cent or
 *    two beyond it.
 *  - The NEXT payout is the one already in play if the investment has a payout line open; otherwise the next calendar
 *    period end on or after the first unpaid day (moved on while even the top of its range is under the minimum
 *    payout, which would roll it into the next one, unless it is the last), due the day after that period ends.
 *    A payout whose days are not yet covered by a published, applied profit period (`awaitedPeriodEnd`) is expected no
 *    earlier than the day after that period ends; it reads as being prepared meanwhile.
 *  - An AMOUNT is shown only once a line is raised for approval (pending_approval, approved) or sent.
 *  - The payouts AFTER the next one (`expectedPayoutsOf`) follow the same rules, each starting the day after the one before it.
 */

export interface DollarRange {
  min: Prisma.Decimal;
  max: Prisma.Decimal;
}

const ZERO = new Prisma.Decimal(0);
export const zeroRange = (): DollarRange => ({ min: ZERO, max: ZERO });

export const addRanges = (a: DollarRange, b: DollarRange): DollarRange => ({ min: a.min.plus(b.min), max: a.max.plus(b.max) });

/** The range over the days `from` to `through`, both counted. Zero when there are none. */
export function rangeFor(principal: Prisma.Decimal, roiMinPct: Prisma.Decimal, roiMaxPct: Prisma.Decimal, from: Date, through: Date): DollarRange {
  const days = dayNumber(through) - dayNumber(from) + 1;
  if (days <= 0) return zeroRange();
  const at = (pct: Prisma.Decimal) => principal.mul(pct).mul(days).div(36500);
  const min = at(roiMinPct).floor();
  const max = Prisma.Decimal.max(at(roiMaxPct).ceil(), min);
  return { min, max };
}

export type NextPayoutState = "scheduled" | "being_prepared" | "on_its_way";

export interface NextPayout {
  state: NextPayoutState;
  /** The day it is expected: the day after the period it covers ends. */
  expectedDate: Date;
  /** The last day it covers. */
  periodEnd: Date;
  range: DollarRange;
  /** Only once a line is raised or sent. */
  amount: Prisma.Decimal | null;
  /** The plain text a person chose to tell the investor while the line is held; null otherwise. */
  holdMessage: string | null;
}

export interface OpenLine {
  status: PayoutStatus;
  cadenceEnd: Date;
  coveredFrom: Date;
  coveredThrough: Date;
  netAmount: Prisma.Decimal;
  holdMessage?: string | null;
}

export interface OutlookInput {
  frequency: PayoutFrequency;
  startDate: Date;
  maturityDate: Date;
  principal: Prisma.Decimal;
  roiMinAnnual: Prisma.Decimal;
  roiMaxAnnual: Prisma.Decimal;
  today: Date;
  /** The last day covered by a PAID payout; null before the first. */
  paidThrough: Date | null;
  /** The payout line in play (one at most), whatever its status. */
  openLine: OpenLine | null;
  minimumPayout: Prisma.Decimal;
  /**
   * The end date of the profit period the days `from`..`through` are still waiting on (null when none is): a payout that cannot be built before that
   * period is published is not expected before the day after it ends. Dates only (portfolio/awaitedPeriod.ts), so nothing a period earned reaches here.
   */
  awaitedPeriodEnd?: (from: Date, through: Date) => Date | null;
}

const AMOUNT_VISIBLE: ReadonlySet<PayoutStatus> = new Set(["pending_approval", "approved", "sent"]);

export function nextPayoutOf(input: OutlookInput): NextPayout | null {
  const lastEarningDay = addDays(input.maturityDate, -1);
  const today = startOfUtcDay(input.today);
  const range = (from: Date, through: Date) => rangeFor(input.principal, input.roiMinAnnual, input.roiMaxAnnual, from, through);

  // Once the maturity date is reached nothing recurs: all that can still be owed is the final payout, and it is already due. It is never shown
  // with a date in the past: it reads "being prepared" and the day it is expected is today at the earliest.
  const pastMaturity = dayNumber(today) >= dayNumber(input.maturityDate);
  const notBeforeToday = (day: Date) => (pastMaturity && dayNumber(day) < dayNumber(today) ? today : day);

  if (input.openLine) {
    const line = input.openLine;
    const periodEnd = line.coveredThrough;
    return {
      state: line.status === "sent" ? "on_its_way" : "being_prepared",
      expectedDate: notBeforeToday(addDays(periodEnd, 1)),
      periodEnd,
      range: range(line.coveredFrom, periodEnd),
      amount: AMOUNT_VISIBLE.has(line.status) ? line.netAmount : null,
      holdMessage: line.holdMessage ?? null,
    };
  }

  const from = input.paidThrough ? addDays(input.paidThrough, 1) : startOfUtcDay(input.startDate);
  if (dayNumber(from) > dayNumber(lastEarningDay)) return null;

  // Not before the day after the profit period it waits on ends.
  const notBeforePeriodEnd = (expected: Date, f: Date, through: Date) => {
    const awaited = input.awaitedPeriodEnd?.(f, through) ?? null;
    return awaited && dayNumber(addDays(awaited, 1)) > dayNumber(expected) ? addDays(awaited, 1) : expected;
  };

  if (pastMaturity) {
    const r = range(from, lastEarningDay);
    return { state: "being_prepared", expectedDate: notBeforePeriodEnd(notBeforeToday(addDays(lastEarningDay, 1)), from, lastEarningDay), periodEnd: lastEarningDay, range: r, amount: null, holdMessage: null };
  }

  let end = nextCadenceEndOnOrAfter(input.frequency, from);
  for (;;) {
    const through = dayNumber(end) < dayNumber(lastEarningDay) ? end : lastEarningDay;
    const r = range(from, through);
    const isFinal = dayNumber(through) === dayNumber(lastEarningDay);
    if (isFinal || r.max.gte(input.minimumPayout)) {
      const expectedDate = addDays(through, 1);
      // The state is about the payout's own date; waiting on a period only moves the date it is expected.
      return { state: dayNumber(today) >= dayNumber(expectedDate) ? "being_prepared" : "scheduled", expectedDate: notBeforePeriodEnd(expectedDate, from, through), periodEnd: through, range: r, amount: null, holdMessage: null };
    }
    end = nextCadenceEndOnOrAfter(input.frequency, addDays(end, 1));
  }
}

/**
 * Every payout still expected, soonest first: the next one, then each one after it up to the final one, worked out by the same rules as the next
 * (each later one starts the day after the one before it ends, as if that one had been paid). Their days are the remaining range's days, split by
 * payout, so each range is rounded outward on its own.
 */
export function expectedPayoutsOf(input: OutlookInput): NextPayout[] {
  const out: NextPayout[] = [];
  for (let next = nextPayoutOf(input); next; next = nextPayoutOf({ ...input, paidThrough: next.periodEnd, openLine: null })) out.push(next);
  return out;
}

/** What is still to come: every unpaid day up to the last earning day (the next payout included). */
export function remainingRange(input: Pick<OutlookInput, "startDate" | "maturityDate" | "principal" | "roiMinAnnual" | "roiMaxAnnual" | "paidThrough">): DollarRange {
  const from = input.paidThrough ? addDays(input.paidThrough, 1) : startOfUtcDay(input.startDate);
  return rangeFor(input.principal, input.roiMinAnnual, input.roiMaxAnnual, from, addDays(input.maturityDate, -1));
}
