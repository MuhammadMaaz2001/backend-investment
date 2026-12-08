import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import { PLATFORM_CURRENCY } from "../config/constants";
import { AppError } from "../errors/AppError";
import { addDays, isoDay, startOfUtcDay } from "../payouts/cadence";
import { loadCashStatement, type CashEntry, type StatementTotals } from "./entries";
import { cashStatementDocument, longDate, usd } from "./document";
import { PERIODIC_STATEMENT_WORDING } from "./documentWording";
import { detailsFor, printable, render, whoIs, type Money, type Who } from "./service";
import type { StatementDocument } from "./pdf";
import { PERIODIC_KINDS, windowLabel, windowStartingOn, windowsEndingBetween, type PeriodicKind } from "./windows";

/**
 * QUARTERLY and ANNUAL statements of ONE investment, on its own calendar from its start date. The same engine as the monthly statement (the cash
 * entries of statements/entries.ts, laid out by statements/document.ts), limited to that investment, plus one more line: the capital held IN THIS
 * INVESTMENT at the end of the window (its locked_principal postings). Nothing of the returns engine is in it. Who gets one, and how it is stored and
 * published, is statements/batches.ts (a weekly `periodic` batch). The windows themselves (the day rule) and their numbers are statements/windows.ts.
 */

export * from "./windows";

// ---------------------------------------------------------------- weeks

export interface WeekPeriod {
  /** A Monday. */
  start: Date;
  /** The Sunday after it. */
  end: Date;
}

/** "2026-10-19" (a Monday) -> that week. 422 for anything else. */
export function parseWeek(week: string): WeekPeriod {
  const match = /^\d{4}-\d{2}-\d{2}$/.exec(week);
  const start = match ? new Date(`${week}T00:00:00.000Z`) : null;
  if (!start || Number.isNaN(start.getTime()) || isoDay(start) !== week) throw new AppError(422, "WEEK_INVALID", "Give the week as the date of its Monday, YYYY-MM-DD, for example 2026-10-19.");
  if (start.getUTCDay() !== 1) throw new AppError(422, "WEEK_INVALID", "A week starts on a Monday. Give the date of its Monday.");
  return { start, end: addDays(start, 6) };
}

/** The Monday of the week `day` is in. */
export function mondayOf(day: Date): Date {
  const d = startOfUtcDay(day);
  return addDays(d, -((d.getUTCDay() + 6) % 7));
}

/** The week before the one `now` is in. */
export const previousWeek = (now: Date): WeekPeriod => {
  const start = addDays(mondayOf(now), -7);
  return { start, end: addDays(start, 6) };
};

export const weekKey = (week: WeekPeriod) => isoDay(week.start);
export const weekLabel = (week: WeekPeriod) => `${longDate(week.start)} to ${longDate(week.end)}`;

// ---------------------------------------------------------------- who gets one

export interface PeriodicSubject {
  investorId: string;
  investmentId: string;
  statementKind: PeriodicKind;
  periodStart: Date;
  periodEnd: Date;
}

/** The statuses an investment has once it was activated (the same as the monthly statements'). */
const ACTIVATED_STATUSES = ["active", "matured", "withdrawn"] as const;

/**
 * Every quarterly and annual window that ENDED in the week, one subject each: investments that were activated and still earning on some day up to
 * the week's end. Sorted by investment, then kind, so a build that stopped carries on in the same order.
 */
export async function periodicCandidates(week: WeekPeriod): Promise<PeriodicSubject[]> {
  const investments = await prisma.investment.findMany({
    where: {
      status: { in: [...ACTIVATED_STATUSES] },
      startDate: { not: null, lte: week.end },
      OR: [{ maturityDate: null }, { maturityDate: { gt: week.start } }],
    },
    select: { id: true, investorId: true, startDate: true, maturityDate: true },
    orderBy: { id: "asc" },
  });
  const out: PeriodicSubject[] = [];
  for (const inv of investments) {
    for (const kind of PERIODIC_KINDS) {
      for (const w of windowsEndingBetween(inv.startDate!, inv.maturityDate, kind, week.start, week.end)) {
        out.push({ investorId: inv.investorId, investmentId: inv.id, statementKind: kind, periodStart: w.start, periodEnd: w.end });
      }
    }
  }
  return out;
}

export const subjectKey = (s: { investmentId: string; statementKind: string }) => `${s.investmentId}:${s.statementKind}`;

// ---------------------------------------------------------------- the document

/**
 * The capital held in ONE investment at the end of the day given: the locked_principal postings of transactions whose source is that investment
 * (activation, reinvestment) or its maturity settlement (the principal unlocked), the attribution dashboard/aum.ts uses per package.
 */
export async function capitalHeldInInvestmentAt(investmentId: string, investorId: string, endInclusive: Date): Promise<Prisma.Decimal> {
  const endExclusive = addDays(endInclusive, 1);
  const rows = await prisma.$queryRaw<{ amount: Prisma.Decimal | null }[]>`
    SELECT SUM(CASE WHEN lp.direction = 'credit' THEN lp.amount ELSE -lp.amount END) AS amount
    FROM ledger_postings lp
    JOIN ledger_accounts la ON la.id = lp.account_id
    JOIN ledger_transactions lt ON lt.id = lp.transaction_id
    LEFT JOIN maturity_settlements ms ON lt.source_type = 'settlement' AND ms.id = lt.source_id
    WHERE la.account_type = 'locked_principal' AND la.owner_type = 'investor' AND la.owner_id = ${investorId}::uuid AND la.currency = ${PLATFORM_CURRENCY}
      AND lt.transaction_date < ${endExclusive}
      AND ((lt.source_type = 'investment' AND lt.source_id = ${investmentId}::uuid) OR ms.investment_id = ${investmentId}::uuid)`;
  return new Prisma.Decimal(rows[0]?.amount ?? 0);
}

export interface RenderedPeriodic {
  bytes: Uint8Array;
  entries: number;
}

/**
 * The PDF of one investment's quarterly or annual statement. The FIRST quarter and the first year also list this investment's entries from before
 * its start date (the deposits that funded it), so the activation never appears without them. A corrected statement says so on its face (the reason
 * is internal and never printed). Throws UnsupportedCharactersError when a detail cannot be printed.
 */
export async function renderPeriodicStatement(subject: PeriodicSubject, now: Date, correction?: { version: number; replacesIssuedOn: Date }): Promise<RenderedPeriodic> {
  const investment = await prisma.investment.findUniqueOrThrow({
    where: { id: subject.investmentId },
    select: { id: true, investorId: true, internalRef: true, startDate: true, maturityDate: true, createdAt: true, package: { select: { name: true } }, investor: { select: { id: true, fullName: true, investorRfid: true } } },
  });
  if (investment.investorId !== subject.investorId || !investment.startDate) throw new Error("periodic statement subject does not match its investment");
  const window = windowStartingOn(investment.startDate, investment.maturityDate, subject.statementKind, subject.periodStart);
  const label = window ? windowLabel(window) : subject.statementKind === "quarterly" ? "Investment quarter" : "Investment year";
  const entriesFrom = window?.index === 0 ? startOfUtcDay(investment.createdAt) : subject.periodStart;

  const { entries, totals } = await loadCashStatement(investment.investorId, { from: entriesFrom, to: subject.periodEnd, investmentId: investment.id });
  const who = await whoIs(investment.investor);
  const held = await capitalHeldInInvestmentAt(investment.id, investment.investorId, subject.periodEnd);
  const doc = periodicStatementDocument({
    who,
    subject,
    internalRef: investment.internalRef,
    packageName: await printable(investment.package.name),
    label,
    showsEarlierEntries: entriesFrom.getTime() < subject.periodStart.getTime(),
    entries,
    totals,
    held,
    now,
    correction,
  });
  return { bytes: await render(doc, now), entries: entries.length };
}

/** One investment's quarterly or annual statement document, from what was read for it: no database, no clock. `packageName` is already printable. */
export function periodicStatementDocument(input: {
  who: Who;
  subject: Pick<PeriodicSubject, "statementKind" | "periodStart" | "periodEnd">;
  internalRef: string;
  packageName: string;
  /** The window's own label ("Investment quarter 1 of year 1"). */
  label: string;
  /** The first window also lists the entries before the start date. */
  showsEarlierEntries: boolean;
  entries: CashEntry[];
  totals: StatementTotals;
  held: Money;
  now: Date;
  correction?: { version: number; replacesIssuedOn: Date };
}): StatementDocument {
  const { who, subject, label, correction } = input;
  const wording = PERIODIC_STATEMENT_WORDING[subject.statementKind];
  const period = `${longDate(subject.periodStart)} to ${longDate(subject.periodEnd)}`;
  return cashStatementDocument({
    title: correction ? wording.correctedTitle : wording.title,
    issuedOn: longDate(input.now),
    subject: `${correction ? "Corrected " : ""}${subject.statementKind === "quarterly" ? "quarterly" : "annual"} statement for investment ${input.internalRef}, ${label.toLowerCase().replace(/^investment /, "")}`,
    intro: PERIODIC_STATEMENT_WORDING.intro,
    details: [
      ...detailsFor(who, Boolean(who.contact)),
      { label: "Investment", value: input.internalRef },
      { label: "Package", value: input.packageName },
      { label: "Statement", value: label },
      { label: "Period", value: period },
      ...(input.showsEarlierEntries ? [{ label: "Also shown", value: `Entries for this investment before ${longDate(subject.periodStart)}, the day it started` }] : []),
      ...(correction ? [{ label: "Status", value: `Corrected statement (version ${correction.version}). It replaces the one issued on ${longDate(correction.replacesIssuedOn)}.`, bold: true }] : []),
    ],
    entries: input.entries,
    totals: input.totals,
    extraCapitalTotals: [{ label: `Capital held in this investment at ${longDate(subject.periodEnd)}`, value: usd(input.held), bold: true }],
    supportEmail: env.SUPPORT_EMAIL,
  });
}
