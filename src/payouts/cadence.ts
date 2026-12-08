import type { PayoutFrequency } from "../generated/prisma/client";
import { dayNumber } from "../returns/calc";

/**
 * When a payout falls due and what it covers, as pure functions: no database, no clock, no I/O (the caller passes
 * "today"), so every rule can be proved by passing dates in. All dates are UTC calendar days.
 *
 *  - A cadence end is the last calendar day of Mar/Jun/Sep/Dec (quarterly), Jun/Dec (half-yearly) or Dec (yearly).
 *    A payout for it is due from the day AFTER it (the period has ended).
 *  - An investment earns from its start date up to, not including, its maturity date (returns/calc.ts's daysActive).
 *  - A payout covers the days from the first one not yet paid (the start date for the first payout) to the cadence
 *    end, or to the last earning day if that comes first. It is built only when every one of those days lies inside
 *    a published, fully applied profit period of the package that ends on or before the cadence end ("covered");
 *    otherwise the investment waits for a profit period.
 *  - The FINAL payout (the investment matured, or is past its maturity date) covers through the last earning day,
 *    and there a period may end after that day: accrual already clips a period's days to the maturity date.
 *  - One payout covers every covered cadence end up to the latest: the latest cadence end that is covered is used.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const CADENCE_MONTHS: Record<PayoutFrequency, readonly number[]> = {
  quarterly: [3, 6, 9, 12],
  half_yearly: [6, 12],
  yearly: [12],
};

const utc = (year: number, month0: number, day: number) => new Date(Date.UTC(year, month0, day));
export const startOfUtcDay = (d: Date) => utc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
const fromDayNumber = (n: number) => new Date(n * DAY_MS);
export const addDays = (d: Date, days: number) => fromDayNumber(dayNumber(d) + days);
export const sameDay = (a: Date, b: Date) => dayNumber(a) === dayNumber(b);
export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** The last calendar day of a month (month 1-12). */
export function lastDayOfMonth(year: number, month1: number): Date {
  return utc(year, month1, 0);
}

/** Every cadence end of `frequency` from `from` to `to` inclusive, oldest first. */
export function cadenceEndsBetween(frequency: PayoutFrequency, from: Date, to: Date): Date[] {
  const out: Date[] = [];
  for (let year = from.getUTCFullYear(); year <= to.getUTCFullYear(); year++) {
    for (const month of CADENCE_MONTHS[frequency]) {
      const end = lastDayOfMonth(year, month);
      if (dayNumber(end) >= dayNumber(from) && dayNumber(end) <= dayNumber(to)) out.push(end);
    }
  }
  return out;
}

/** The latest cadence end strictly before `today`: the most recent period that has ended. */
export function latestCadenceEndBefore(frequency: PayoutFrequency, today: Date): Date {
  const yesterday = addDays(startOfUtcDay(today), -1);
  const ends = cadenceEndsBetween(frequency, utc(yesterday.getUTCFullYear() - 1, 0, 1), yesterday);
  return ends[ends.length - 1];
}

/** The next cadence end on or after `day`. */
export function nextCadenceEndOnOrAfter(frequency: PayoutFrequency, day: Date): Date {
  return cadenceEndsBetween(frequency, startOfUtcDay(day), utc(day.getUTCFullYear() + 1, 11, 31))[0];
}

export interface Span {
  start: Date;
  end: Date;
}

/** The first day of [from, to] that no span covers, or null when every day is covered. Spans may arrive in any order. */
export function firstUncoveredDay(spans: Span[], from: Date, to: Date): Date | null {
  const sorted = [...spans].sort((a, b) => dayNumber(a.start) - dayNumber(b.start));
  let day = dayNumber(from);
  const last = dayNumber(to);
  for (const span of sorted) {
    if (day > last) break;
    if (dayNumber(span.end) < day) continue;
    if (dayNumber(span.start) > day) return fromDayNumber(day);
    day = dayNumber(span.end) + 1;
  }
  return day > last ? null : fromDayNumber(day);
}

export interface PlanInput {
  frequency: PayoutFrequency;
  status: "active" | "matured";
  startDate: Date;
  maturityDate: Date;
  today: Date;
  /** The `covered_through` of the investment's last paid payout; null before its first. */
  paidThrough: Date | null;
  /** The profit periods that may count: published, fully applied, no reversal waiting, and which carry unpaid
   * distributions of this investment. */
  spans: Span[];
}

export type PayoutPlan =
  | {
      kind: "line";
      cadenceEnd: Date;
      isFinal: boolean;
      coveredFrom: Date;
      coveredThrough: Date;
      /** Distributions in periods ending after this day are left for a later payout; null = no limit (a final payout). */
      periodEndLimit: Date | null;
    }
  | { kind: "waiting_for_period"; cadenceEnd: Date; isFinal: boolean; coveredFrom: Date; firstUncoveredDay: Date }
  | { kind: "not_due" };

/** What, if anything, an investment's next payout is, as of `today`. */
export function planPayout(input: PlanInput): PayoutPlan {
  const lastEarningDay = addDays(input.maturityDate, -1);
  const from = input.paidThrough ? addDays(input.paidThrough, 1) : startOfUtcDay(input.startDate);
  if (dayNumber(from) > dayNumber(lastEarningDay)) return { kind: "not_due" };

  const finalDue = input.status === "matured" || dayNumber(input.maturityDate) <= dayNumber(input.today);
  const spansEndingBy = (limit: Date | null) => input.spans.filter((s) => limit === null || dayNumber(s.end) <= dayNumber(limit));

  let waiting: PayoutPlan | null = null;

  if (finalDue) {
    const gap = firstUncoveredDay(spansEndingBy(null), from, lastEarningDay);
    if (gap === null) {
      return { kind: "line", cadenceEnd: lastEarningDay, isFinal: true, coveredFrom: from, coveredThrough: lastEarningDay, periodEndLimit: null };
    }
    waiting = { kind: "waiting_for_period", cadenceEnd: lastEarningDay, isFinal: true, coveredFrom: from, firstUncoveredDay: gap };
  }

  // Ordinary cadence ends, the latest first, back to the first one that still has days to pay.
  const latest = latestCadenceEndBefore(input.frequency, input.today);
  const ends = cadenceEndsBetween(input.frequency, from, latest).reverse();
  for (const end of ends) {
    const through = dayNumber(end) < dayNumber(lastEarningDay) ? end : lastEarningDay;
    const gap = firstUncoveredDay(spansEndingBy(end), from, through);
    if (gap === null) {
      return { kind: "line", cadenceEnd: end, isFinal: sameDay(through, lastEarningDay), coveredFrom: from, coveredThrough: through, periodEndLimit: end };
    }
    if (!waiting) waiting = { kind: "waiting_for_period", cadenceEnd: end, isFinal: sameDay(through, lastEarningDay), coveredFrom: from, firstUncoveredDay: gap };
  }
  return waiting ?? { kind: "not_due" };
}
