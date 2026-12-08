import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import { PLATFORM_CURRENCY } from "../config/constants";
import { AppError } from "../errors/AppError";
import { isoDay, addDays } from "../payouts/cadence";
import { loadCashStatement, type CashEntry, type StatementTotals } from "./entries";
import { cashStatementDocument, longDate, usd } from "./document";
import { detailsFor, render, whoIs, type Money, type Who } from "./service";
import type { StatementDocument } from "./pdf";
import { BRAND } from "../config/brand";

/**
 * One investor's MONTHLY statement (Slice 7.5): the account statement's engine (statements/entries.ts reads the cash entries out of ledger postings,
 * statements/document.ts lays them out) over one calendar month in UTC, plus one more line: the capital the investor holds with the company at the end of
 * the month, read from their locked_principal postings. Nothing of the returns engine is in it. Who gets one, and how it is stored and published,
 * is statements/batches.ts.
 */

export const MONTHLY_STATEMENT_TITLE = "Monthly Statement";
export const CORRECTED_MONTHLY_STATEMENT_TITLE = "Monthly Statement (Corrected)";

export interface MonthPeriod {
  /** The first day of the month. */
  start: Date;
  /** The last day of the month. */
  end: Date;
}

/** "2026-10" -> its first and last day (UTC). 422 for anything else. */
export function parseMonth(month: string): MonthPeriod {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!match) throw new AppError(422, "MONTH_INVALID", "Give the month as YYYY-MM, for example 2026-10.");
  const year = Number(match[1]);
  const m = Number(match[2]);
  return { start: new Date(Date.UTC(year, m - 1, 1)), end: new Date(Date.UTC(year, m, 0)) };
}

export const monthLabel = (period: MonthPeriod) => period.start.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
export const monthKey = (period: MonthPeriod) => isoDay(period.start).slice(0, 7);

/** The month before the one `now` is in. */
export function previousMonth(now: Date): string {
  return isoDay(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))).slice(0, 7);
}

/**
 * Investors a month's statements are made for: anyone with an investment that was running at any point in the month, and anyone whose accounts had
 * a ledger movement in it. Nobody else (no empty statements).
 */
export async function monthlyCandidates(period: MonthPeriod): Promise<string[]> {
  const endExclusive = addDays(period.end, 1);
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT i.investor_id AS id
    FROM investments i
    WHERE i.start_date IS NOT NULL AND i.start_date <= ${period.end}::date
      AND (i.maturity_date IS NULL OR i.maturity_date > ${period.start}::date)
      AND i.status IN ('active', 'matured', 'withdrawn')
    UNION
    SELECT la.owner_id AS id
    FROM ledger_postings lp
    JOIN ledger_accounts la ON la.id = lp.account_id
    JOIN ledger_transactions lt ON lt.id = lp.transaction_id
    WHERE la.owner_type = 'investor' AND lt.transaction_date >= ${period.start} AND lt.transaction_date < ${endExclusive}`;
  return rows.map((r) => r.id).sort();
}

/** The investor's locked principal at the end of the last day given, from postings (the stored balance is today's, not that day's). */
export async function capitalHeldAt(investorId: string, endInclusive: Date): Promise<Prisma.Decimal> {
  const endExclusive = addDays(endInclusive, 1);
  const rows = await prisma.$queryRaw<{ amount: Prisma.Decimal | null }[]>`
    SELECT SUM(CASE WHEN lp.direction = 'credit' THEN lp.amount ELSE -lp.amount END) AS amount
    FROM ledger_postings lp
    JOIN ledger_accounts la ON la.id = lp.account_id
    JOIN ledger_transactions lt ON lt.id = lp.transaction_id
    WHERE la.account_type = 'locked_principal' AND la.owner_type = 'investor' AND la.owner_id = ${investorId}::uuid
      AND la.currency = ${PLATFORM_CURRENCY} AND lt.transaction_date < ${endExclusive}`;
  return new Prisma.Decimal(rows[0]?.amount ?? 0);
}

export interface RenderedMonthly {
  bytes: Uint8Array;
  entries: number;
}

/**
 * The PDF of one investor's statement for a month. For a CORRECTED statement `correction` says which version it is and when the one it replaces was
 * issued; the document says so on its face (the reason a person gave is internal and is never printed). Throws UnsupportedCharactersError when a
 * detail cannot be printed.
 */
export async function renderMonthlyStatement(investorId: string, period: MonthPeriod, now: Date, correction?: { version: number; replacesIssuedOn: Date }): Promise<RenderedMonthly> {
  const investor = await prisma.investorProfile.findUniqueOrThrow({ where: { id: investorId }, select: { id: true, fullName: true, investorRfid: true } });
  const { entries, totals } = await loadCashStatement(investor.id, { from: period.start, to: period.end });
  const who = await whoIs(investor);
  const held = await capitalHeldAt(investor.id, period.end);
  const doc = monthlyStatementDocument({ who, period, entries, totals, held, now, correction });
  return { bytes: await render(doc, now), entries: entries.length };
}

/** One month's statement document, from what was read for it: no database, no clock. */
export function monthlyStatementDocument(input: {
  who: Who;
  period: MonthPeriod;
  entries: CashEntry[];
  totals: StatementTotals;
  held: Money;
  now: Date;
  correction?: { version: number; replacesIssuedOn: Date };
}): StatementDocument {
  const { who, period, correction } = input;
  const label = monthLabel(period);
  return cashStatementDocument({
    title: correction ? CORRECTED_MONTHLY_STATEMENT_TITLE : MONTHLY_STATEMENT_TITLE,
    issuedOn: longDate(input.now),
    subject: `${correction ? "Corrected monthly" : "Monthly"} statement ${label}`,
    intro: `Your cash entries for ${label}: deposits, the activation of your investment, payouts and refunds. All amounts are in USD. This statement does not show profit or returns.`,
    details: [
      ...detailsFor(who, Boolean(who.contact)),
      { label: "Month", value: label },
      { label: "Period", value: `${longDate(period.start)} to ${longDate(period.end)}` },
      ...(correction
        ? [{ label: "Status", value: `Corrected statement (version ${correction.version}). It replaces the one issued on ${longDate(correction.replacesIssuedOn)}.`, bold: true }]
        : []),
    ],
    entries: input.entries,
    totals: input.totals,
    extraCapitalTotals: [{ label: `Capital held with ${BRAND.company} at ${longDate(period.end)}`, value: usd(input.held), bold: true }],
    supportEmail: env.SUPPORT_EMAIL,
  });
}
