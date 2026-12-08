import { addDays, startOfUtcDay } from "../payouts/cadence";

/**
 * The windows of ONE investment's QUARTERLY and ANNUAL statements, and the numbers each is known by. Pure date rules, with no imports beyond the
 * calendar helpers, so the document lists can number a statement without importing the statements engine (statements/periodic.ts).
 *
 * THE DAY RULE. Every boundary is counted from the start date S, never chained from the one before:
 *   boundary(m months) = S + m/12 years when m is a multiple of 12 (the rule activation uses for the maturity date, so the last year ends exactly the
 *                        day before maturity, a 29 February start included: its anniversary is 1 March);
 *                        S + m months otherwise, falling back to the month's last day when it has no such day (31 Jan + 3 months = 30 Apr).
 *   quarter k (from 0) = [boundary(3k), boundary(3k + 3) - 1 day]; year k = [boundary(12k), boundary(12k + 12) - 1 day].
 * Windows never overlap and leave no gap. A window is cut at the investment's last earning day (maturity date - 1, the start date counts and the
 * maturity date does not, as returns/calc.ts), so an early exit (whose approval moves the maturity date to that day) ends with a short final window;
 * nothing is issued for days after it. A statement is due once its window's last day has passed.
 */

export type PeriodicKind = "quarterly" | "annual";
export const PERIODIC_KINDS: readonly PeriodicKind[] = ["quarterly", "annual"];

export interface InvestmentWindow {
  kind: PeriodicKind;
  /** 0 for the first quarter (or year), 1 for the next ... */
  index: number;
  start: Date;
  end: Date;
  /** True when the window was cut short at the investment's last earning day. */
  final: boolean;
}

function addMonthsClamped(d: Date, months: number): Date {
  const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d.getUTCDate(), lastDay)));
}

function addYears(d: Date, years: number): Date {
  const out = new Date(d);
  out.setUTCFullYear(out.getUTCFullYear() + years);
  return out;
}

/** The boundary `months` after the start date (see the day rule above). */
export function boundary(start: Date, months: number): Date {
  const s = startOfUtcDay(start);
  return months % 12 === 0 ? addYears(s, months / 12) : addMonthsClamped(s, months);
}

/** The investment's `index`-th window of a kind, cut at the last earning day; null when it starts after that day. */
export function windowAt(start: Date, maturity: Date | null, kind: PeriodicKind, index: number): InvestmentWindow | null {
  const step = kind === "quarterly" ? 3 : 12;
  const from = boundary(start, step * index);
  const naturalEnd = addDays(boundary(start, step * (index + 1)), -1);
  const lastEarningDay = maturity ? addDays(startOfUtcDay(maturity), -1) : null;
  if (lastEarningDay && from.getTime() > lastEarningDay.getTime()) return null;
  const cut = lastEarningDay !== null && lastEarningDay.getTime() < naturalEnd.getTime();
  return { kind, index, start: from, end: cut ? lastEarningDay! : naturalEnd, final: cut };
}

/** Every window of a kind whose LAST day falls within [from, to]. */
export function windowsEndingBetween(start: Date, maturity: Date | null, kind: PeriodicKind, from: Date, to: Date): InvestmentWindow[] {
  const out: InvestmentWindow[] = [];
  for (let index = 0; ; index += 1) {
    const w = windowAt(start, maturity, kind, index);
    if (!w || w.start.getTime() > to.getTime()) break;
    if (w.end.getTime() >= from.getTime() && w.end.getTime() <= to.getTime()) out.push(w);
    if (w.final) break;
  }
  return out;
}

/** The window of a kind that starts on `periodStart` (what a stored item names), or null. */
export function windowStartingOn(start: Date, maturity: Date | null, kind: PeriodicKind, periodStart: Date): InvestmentWindow | null {
  for (let index = 0; ; index += 1) {
    const w = windowAt(start, maturity, kind, index);
    if (!w || w.start.getTime() > periodStart.getTime()) return null;
    if (w.start.getTime() === periodStart.getTime()) return w;
  }
}

export interface WindowNumbers {
  /** A quarter's number within its investment year (1-4), or the year's number (1, 2 ...). */
  periodNumber: number;
  /** For a quarter, the investment year it falls in; null for an annual window. */
  yearNumber: number | null;
}

/** The numbers a window is known by, the ones its PDF prints ("quarter 2 of year 1", "year 1"). */
export function windowNumbers(w: Pick<InvestmentWindow, "kind" | "index">): WindowNumbers {
  return w.kind === "quarterly" ? { periodNumber: (w.index % 4) + 1, yearNumber: Math.floor(w.index / 4) + 1 } : { periodNumber: w.index + 1, yearNumber: null };
}

const NO_NUMBERS = { periodNumber: null, yearNumber: null } as const;

/**
 * The numbers of a stored quarterly or annual statement (or batch item), from its investment's start date and the first day of its window; nulls for
 * any other statement. They depend on the start date alone, so a maturity moved by an early exit never renumbers a statement already issued.
 */
export function statementWindowNumbers(s: { kind: string | null; periodStart: Date | null }, investmentStart: Date | null | undefined): { periodNumber: number | null; yearNumber: number | null } {
  if ((s.kind !== "quarterly" && s.kind !== "annual") || !s.periodStart || !investmentStart) return NO_NUMBERS;
  const w = windowStartingOn(investmentStart, null, s.kind, s.periodStart);
  return w ? windowNumbers(w) : NO_NUMBERS;
}

/** "Investment quarter 2 of year 1", "Investment year 1"; a cut window says it is the last. */
export function windowLabel(w: Pick<InvestmentWindow, "kind" | "index" | "final">): string {
  const n = windowNumbers(w);
  const base = w.kind === "quarterly" ? `Investment quarter ${n.periodNumber} of year ${n.yearNumber}` : `Investment year ${n.periodNumber}`;
  return w.final ? `${base} (final period)` : base;
}
