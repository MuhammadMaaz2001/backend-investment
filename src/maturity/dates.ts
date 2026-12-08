/** The start (00:00 UTC) of the day `date` falls in: how every maturity date and effective date is compared. */
export function utcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}
