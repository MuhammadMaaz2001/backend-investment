import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { isoDay } from "../../payouts/cadence";
import { money } from "../ledgerAsOf";
import type { GeneratedReport, ReportPeriod } from "../types";
import { BRAND } from "../../config/brand";

/**
 * Profit distribution report: what each investment was credited for every profit period that ENDS in the reporting period (dated by the period it
 * belongs to, with the day it was published as a column). Admin-only: it holds the split, the company's share, the floor and cap, and the buffer and
 * advance movements, none of which an investor ever sees. The totals carry the figure the ledger holds for the same distributions (the credit to
 * profit_accrued of each accrual entry), so the report and the books can be seen to agree.
 */

const ZERO = new Prisma.Decimal(0);

export async function generateProfitDistribution(period: ReportPeriod): Promise<GeneratedReport> {
  const distributions = await prisma.distribution.findMany({
    where: { profitPeriod: { periodEnd: { gte: period.start, lte: period.end }, status: { in: ["published", "reversed"] } } },
    include: {
      profitPeriod: { select: { periodStart: true, periodEnd: true, publishedAt: true, status: true, package: { select: { name: true } } } },
      investment: { select: { internalRef: true, investor: { select: { fullName: true, investorRfid: true } } } },
    },
    orderBy: [{ profitPeriod: { periodEnd: "asc" } }, { id: "asc" }],
  });
  const live = distributions.filter((d) => d.status !== "reversed");

  const sum = (rows: typeof distributions, pick: (d: (typeof distributions)[number]) => Prisma.Decimal) => rows.reduce((t, d) => t.plus(pick(d)), ZERO);

  const ledgerIds = live.map((d) => d.ledgerTransactionId).filter((id): id is string => Boolean(id));
  const ledger = ledgerIds.length
    ? await prisma.$queryRaw<{ amount: Prisma.Decimal | null }[]>`
        SELECT SUM(lp.amount) AS amount FROM ledger_postings lp JOIN ledger_accounts la ON la.id = lp.account_id
        WHERE lp.transaction_id = ANY(${ledgerIds}::uuid[]) AND la.account_type = 'profit_accrued' AND la.owner_type = 'investor' AND lp.direction = 'credit'`
    : [{ amount: null }];
  const ledgerCredited = new Prisma.Decimal(ledger[0]?.amount ?? 0);

  const byPackage = new Map<string, { investments: number; gross: Prisma.Decimal; investor: Prisma.Decimal; bricketx: Prisma.Decimal; credited: Prisma.Decimal }>();
  for (const d of live) {
    const name = d.profitPeriod.package.name;
    const e = byPackage.get(name) ?? { investments: 0, gross: ZERO, investor: ZERO, bricketx: ZERO, credited: ZERO };
    e.investments += 1;
    e.gross = e.gross.plus(d.grossAmount);
    e.investor = e.investor.plus(d.actualInvestorShare);
    e.bricketx = e.bricketx.plus(d.bricketxShare);
    e.credited = e.credited.plus(d.creditedAmount);
    byPackage.set(name, e);
  }

  return {
    sheets: [
      {
        name: "Summary",
        columns: [
          { header: "Measure", key: "measure", kind: "text", width: 62 },
          { header: "Count", key: "count", kind: "int" },
          { header: "Amount (USD)", key: "amount", kind: "money" },
        ],
        rows: [
          { measure: `Profit periods ending ${isoDay(period.start)} to ${isoDay(period.end)}`, count: null, amount: null },
          { measure: "Distributions in force: credited to investors", count: live.length, amount: money(sum(live, (d) => d.creditedAmount)) },
          { measure: "The same distributions per the ledger (credit to profit accrued)", count: ledgerIds.length, amount: money(ledgerCredited) },
          { measure: "Distributions in force: gross profit", count: null, amount: money(sum(live, (d) => d.grossAmount)) },
          { measure: "Distributions in force: investors' share of the profit", count: null, amount: money(sum(live, (d) => d.actualInvestorShare)) },
          { measure: `Distributions in force: ${BRAND.company}'s share of the profit`, count: null, amount: money(sum(live, (d) => d.bricketxShare)) },
          { measure: "Distributions reversed since (not counted above)", count: distributions.length - live.length, amount: money(sum(distributions.filter((d) => d.status === "reversed"), (d) => d.creditedAmount)) },
        ],
      },
      {
        name: "By package",
        columns: [
          { header: "Package", key: "package", kind: "text", width: 36 },
          { header: "Investments", key: "investments", kind: "int" },
          { header: "Gross profit", key: "gross", kind: "money" },
          { header: "Investors' share", key: "investor", kind: "money" },
          { header: `${BRAND.companyLabel}'s share`, key: "bricketx", kind: "money" },
          { header: "Credited", key: "credited", kind: "money" },
        ],
        rows: [...byPackage.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([name, e]) => ({ package: name, investments: e.investments, gross: money(e.gross), investor: money(e.investor), bricketx: money(e.bricketx), credited: money(e.credited) })),
      },
      {
        name: "Distributions",
        detail: true,
        columns: [
          { header: "Package", key: "package", kind: "text", width: 30 },
          { header: "Period start", key: "periodStart", kind: "date" },
          { header: "Period end", key: "periodEnd", kind: "date" },
          { header: "Published on", key: "publishedAt", kind: "date" },
          { header: "Investor", key: "investor", kind: "text", width: 30 },
          { header: "RFID", key: "rfid", kind: "text", width: 18 },
          { header: "Investment", key: "investment", kind: "text", width: 14 },
          { header: "Days in period", key: "daysInPeriod", kind: "int" },
          { header: "Days active", key: "daysActive", kind: "int" },
          { header: "Capital base", key: "capitalBase", kind: "money" },
          { header: "Annual rate %", key: "rate", kind: "percent" },
          { header: "Investor share %", key: "sharePct", kind: "percent" },
          { header: "Gross profit", key: "gross", kind: "money" },
          { header: "Investor's share", key: "investorShare", kind: "money" },
          { header: `${BRAND.companyLabel}'s share`, key: "bricketxShare", kind: "money" },
          { header: "Floor", key: "floor", kind: "money" },
          { header: "Cap", key: "cap", kind: "money" },
          { header: "Credited", key: "credited", kind: "money" },
          { header: "Outcome", key: "outcome", kind: "text", width: 22 },
          { header: "Buffer added", key: "bufferAdded", kind: "money" },
          { header: "Buffer used", key: "bufferUsed", kind: "money" },
          { header: "Advance added", key: "advanceAdded", kind: "money" },
          { header: "Advance repaid", key: "advanceRepaid", kind: "money" },
          { header: "Status", key: "status", kind: "text", width: 12 },
        ],
        rows: distributions.map((d) => ({
          package: d.profitPeriod.package.name,
          periodStart: d.profitPeriod.periodStart,
          periodEnd: d.profitPeriod.periodEnd,
          publishedAt: d.profitPeriod.publishedAt,
          investor: d.investment.investor.fullName,
          rfid: d.investment.investor.investorRfid ?? "",
          investment: d.investment.internalRef,
          daysInPeriod: d.daysInPeriod,
          daysActive: d.daysActive,
          capitalBase: money(d.capitalBase),
          rate: Number(d.rateAnnual),
          sharePct: Number(d.investorSharePct),
          gross: money(d.grossAmount),
          investorShare: money(d.actualInvestorShare),
          bricketxShare: money(d.bricketxShare),
          floor: money(d.floorAmount),
          cap: money(d.capAmount),
          credited: money(d.creditedAmount),
          outcome: d.outcome,
          bufferAdded: money(d.bufferAdded),
          bufferUsed: money(d.bufferUsed),
          advanceAdded: money(d.advanceAdded),
          advanceRepaid: money(d.advanceRepaid),
          status: d.status,
        })),
      },
    ],
  };
}
