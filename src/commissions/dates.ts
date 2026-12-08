/** Calendar-day helpers for commissions and agents. A day is a UTC midnight `Date` (Postgres DATE columns read back that way). */

export const startOfUtcDay = (d: Date): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
export const todayUtc = (): Date => startOfUtcDay(new Date());
export const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

export function addDaysUtc(d: Date, days: number): Date {
  const r = new Date(d);
  r.setUTCDate(r.getUTCDate() + days);
  return r;
}

/** Adds calendar months, keeping the day of the month where the target month has it (31 Jan + 1 month is 28/29 Feb). */
export function addMonthsUtc(d: Date, months: number): Date {
  const day = d.getUTCDate();
  const r = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, lastDay));
  return r;
}

/** Parses a YYYY-MM-DD string as a UTC day. */
export const parseDay = (s: string): Date => new Date(`${s}T00:00:00.000Z`);
