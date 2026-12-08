import { Prisma } from "../../generated/prisma/client";
import type { InvestmentStatus } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { addDays, isoDay } from "../../payouts/cadence";
import { longDate, usd } from "../../statements/document";
import { lockedByPackage, money } from "../ledgerAsOf";
import { plainWords } from "../labels";
import type { GeneratedReport, ReportPeriod } from "../types";
import { BRAND } from "../../config/brand";

/**
 * Package performance report: per package, its terms, the investments standing at the start and end of the period (by their events), what was
 * activated, matured and exited early in it, the capital locked at both ends (from postings), what the profit periods ENDING in it produced (gross,
 * credited, the company's share, buffer and advance, from the distributions), payouts paid, the realised annualised return to investors (credited ÷
 * capital-days × 365) and the days not yet covered by a published, applied profit period. Admin only. The PDF never shows a period's gross profit
 * rate (the Excel's profit periods sheet does) and names no investor.
 */

const ZERO = new Prisma.Decimal(0);
const DAY_MS = 86_400_000;

/** Credited ÷ (capital × days) × 365, as a percentage with two decimals; null when nothing was earning. */
export function realisedAnnualReturn(credited: Prisma.Decimal, capitalDays: Prisma.Decimal): number | null {
  if (capitalDays.isZero()) return null;
  return Number(credited.div(capitalDays).times(365).times(100).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2));
}

export async function generatePackagePerformance(period: ReportPeriod): Promise<GeneratedReport> {
  const startCutoff = period.start; // the end of the day before the period
  const endCutoff = addDays(period.end, 1);
  const within = { gte: period.start, lt: endCutoff };

  const [packages, investments, distributions, settlements, payouts, lockedStart, lockedEnd] = await Promise.all([
    prisma.package.findMany({
      select: {
        id: true,
        name: true,
        status: true,
        isDynamic: true,
        tenureYears: true,
        minInvestment: true,
        roiMin: true,
        roiMax: true,
        defaultInvestorSharePct: true,
        profitPeriods: { select: { periodStart: true, periodEnd: true, rateAnnual: true, investorSharePct: true, packageDefaultSharePct: true, status: true, publishedAt: true, accrualCompletedAt: true, reversedAt: true }, orderBy: { periodStart: "asc" } },
      },
      orderBy: { name: "asc" },
    }),
    prisma.investment.findMany({
      // Made by the end of the period, or credited for a period ending in it.
      where: { OR: [{ createdAt: { lt: endCutoff } }, { distributions: { some: { status: { not: "reversed" }, profitPeriod: { periodEnd: { gte: period.start, lte: period.end }, status: "published" } } } }] },
      select: {
        id: true,
        createdAt: true,
        packageId: true,
        internalRef: true,
        principal: true,
        status: true,
        startDate: true,
        maturityDate: true,
        roiMinAnnual: true,
        roiMaxAnnual: true,
        investor: { select: { fullName: true, investorRfid: true } },
        events: { where: { createdAt: { lt: endCutoff } }, select: { type: true, toStatus: true, createdAt: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
      },
    }),
    prisma.distribution.findMany({
      where: { status: { not: "reversed" }, profitPeriod: { periodEnd: { gte: period.start, lte: period.end }, status: "published" } },
      select: { investmentId: true, capitalBase: true, daysActive: true, grossAmount: true, creditedAmount: true, bricketxShare: true, bufferAdded: true, bufferUsed: true, advanceAdded: true, advanceRepaid: true, profitPeriod: { select: { packageId: true } } },
    }),
    prisma.maturitySettlement.findMany({ where: { status: "settled", settledAt: within }, select: { kind: true, principalUnlocked: true, investment: { select: { packageId: true } } } }),
    prisma.payout.findMany({ where: { status: "paid", paidDate: { gte: period.start, lte: period.end } }, select: { netAmount: true, investment: { select: { packageId: true } } } }),
    lockedByPackage(startCutoff),
    lockedByPackage(endCutoff),
  ]);

  const statusAt = (inv: (typeof investments)[number], cutoff: Date): InvestmentStatus | null => {
    const before = inv.events.filter((e) => e.createdAt < cutoff);
    if (before.length) return before.at(-1)!.toStatus;
    return inv.events.length === 0 && inv.createdAt < cutoff ? inv.status : null; // no events at all: it predates them
  };
  const coverEnd = new Date(Math.min(period.end.getTime(), new Date(`${isoDay(new Date())}T00:00:00.000Z`).getTime()));

  const rows = packages.map((p) => {
    const mine = investments.filter((i) => i.packageId === p.id);
    const activated = mine.filter((i) => i.events.some((e) => e.type === "activated" && e.createdAt >= period.start));
    const dist = distributions.filter((d) => d.profitPeriod.packageId === p.id);
    const sum = (pick: (d: (typeof dist)[number]) => Prisma.Decimal) => dist.reduce((t, d) => t.plus(pick(d)), ZERO);
    const credited = sum((d) => d.creditedAmount);
    const capitalDays = dist.reduce((t, d) => t.plus(d.capitalBase.times(d.daysActive)), ZERO);
    const settled = settlements.filter((s) => s.investment.packageId === p.id);
    const applied = p.profitPeriods.filter((pp) => pp.status === "published" && pp.accrualCompletedAt);
    let uncovered = 0;
    for (let t = period.start.getTime(); t <= coverEnd.getTime(); t += DAY_MS) if (!applied.some((pp) => pp.periodStart.getTime() <= t && pp.periodEnd.getTime() >= t)) uncovered += 1;
    return {
      p,
      periodsInRange: p.profitPeriods.filter((pp) => pp.periodEnd >= period.start && pp.periodEnd <= period.end),
      row: {
        name: p.name,
        status: plainWords(p.status),
        tenure: p.isDynamic ? "Investor chooses" : p.tenureYears ? `${p.tenureYears} years` : "",
        minimum: money(p.minInvestment),
        roiRange: p.roiMin && p.roiMax ? `${p.roiMin.toFixed(2)}% to ${p.roiMax.toFixed(2)}%` : "",
        defaultShare: Number(p.defaultInvestorSharePct),
        activeAtStart: mine.filter((i) => statusAt(i, startCutoff) === "active").length,
        activeAtEnd: mine.filter((i) => statusAt(i, endCutoff) === "active").length,
        activatedCount: activated.length,
        activatedCapital: money(activated.reduce((t, i) => t.plus(i.principal), ZERO)),
        maturedCount: settled.filter((s) => s.kind === "maturity").length,
        exitedCount: settled.filter((s) => s.kind === "early_exit").length,
        unlocked: money(settled.reduce((t, s) => t.plus(s.principalUnlocked), ZERO)),
        lockedStart: money(lockedStart.get(p.id) ?? ZERO),
        lockedEnd: money(lockedEnd.get(p.id) ?? ZERO),
        periods: p.profitPeriods.filter((pp) => pp.periodEnd >= period.start && pp.periodEnd <= period.end && pp.status === "published").length,
        gross: money(sum((d) => d.grossAmount)),
        credited: money(credited),
        bricketx: money(sum((d) => d.bricketxShare)),
        bufferNet: money(sum((d) => d.bufferAdded.minus(d.bufferUsed))),
        advanceNet: money(sum((d) => d.advanceAdded.minus(d.advanceRepaid))),
        payouts: money(payouts.filter((x) => x.investment.packageId === p.id).reduce((t, x) => t.plus(x.netAmount), ZERO)),
        realised: realisedAnnualReturn(credited, capitalDays),
        uncovered,
      },
    };
  });

  const creditedByInvestment = new Map<string, Prisma.Decimal>();
  for (const d of distributions) creditedByInvestment.set(d.investmentId, (creditedByInvestment.get(d.investmentId) ?? ZERO).plus(d.creditedAmount));
  const packageName = new Map(packages.map((p) => [p.id, p.name]));
  const standing = investments.filter((i) => {
    const atEnd = statusAt(i, endCutoff);
    return (atEnd !== null && !["draft", "cancelled", "funding_reversed"].includes(atEnd)) || creditedByInvestment.has(i.id);
  });
  const shown = rows.filter((r) => r.row.activeAtEnd > 0 || r.row.activatedCount > 0 || r.row.lockedEnd !== 0 || r.row.periods > 0 || r.row.payouts !== 0);
  const total = (pick: (r: (typeof rows)[number]["row"]) => number) => money(rows.reduce((t, r) => t.plus(pick(r.row)), ZERO));

  return {
    sheets: [
      {
        name: "Summary",
        columns: [
          { header: "Measure", key: "measure", kind: "text", width: 60 },
          { header: "Amount (USD)", key: "amount", kind: "money" },
        ],
        rows: [
          { measure: `Period ${isoDay(period.start)} to ${isoDay(period.end)}`, amount: null },
          { measure: "Capital locked at the start of the period", amount: total((r) => r.lockedStart) },
          { measure: "Capital locked at the end of the period", amount: total((r) => r.lockedEnd) },
          { measure: "Capital activated in the period", amount: total((r) => r.activatedCapital) },
          { measure: "Credited to investors for profit periods ending in the period", amount: total((r) => r.credited) },
          { measure: `${BRAND.Company}'s share of those periods`, amount: total((r) => r.bricketx) },
          { measure: "Payouts paid in the period (net)", amount: total((r) => r.payouts) },
        ],
      },
      {
        name: "By package",
        columns: [
          { header: "Package", key: "name", kind: "text", width: 30 },
          { header: "Status now", key: "status", kind: "text", width: 12 },
          { header: "Tenure", key: "tenure", kind: "text", width: 16 },
          { header: "Minimum investment", key: "minimum", kind: "money" },
          { header: "Annual return range now", key: "roiRange", kind: "text", width: 18 },
          { header: "Default investor share %", key: "defaultShare", kind: "percent" },
          { header: "Active at the start", key: "activeAtStart", kind: "int" },
          { header: "Active at the end", key: "activeAtEnd", kind: "int" },
          { header: "Activated in the period", key: "activatedCount", kind: "int" },
          { header: "Capital activated", key: "activatedCapital", kind: "money" },
          { header: "Matured in the period", key: "maturedCount", kind: "int" },
          { header: "Exited early in the period", key: "exitedCount", kind: "int" },
          { header: "Principal unlocked", key: "unlocked", kind: "money" },
          { header: "Capital locked at the start", key: "lockedStart", kind: "money" },
          { header: "Capital locked at the end", key: "lockedEnd", kind: "money" },
          { header: "Profit periods ending in the period", key: "periods", kind: "int" },
          { header: "Gross profit", key: "gross", kind: "money" },
          { header: "Credited to investors", key: "credited", kind: "money" },
          { header: `${BRAND.companyLabel}'s share`, key: "bricketx", kind: "money" },
          { header: "Profit buffer, net", key: "bufferNet", kind: "money" },
          { header: `${BRAND.companyLabel} advance, net`, key: "advanceNet", kind: "money" },
          { header: "Payouts paid (net)", key: "payouts", kind: "money" },
          { header: "Realised annual return to investors %", key: "realised", kind: "percent" },
          { header: "Days not yet covered by a profit period", key: "uncovered", kind: "int" },
        ],
        rows: rows.map((r) => r.row),
      },
      {
        name: "Profit periods",
        columns: [
          { header: "Package", key: "name", kind: "text", width: 30 },
          { header: "From", key: "start", kind: "date" },
          { header: "To", key: "end", kind: "date" },
          { header: "Gross profit rate (annual) %", key: "rate", kind: "percent" },
          { header: "Investor share %", key: "share", kind: "percent" },
          { header: "Default investor share %", key: "defaultShare", kind: "percent" },
          { header: "Status now", key: "status", kind: "text", width: 16 },
          { header: "Published on", key: "published", kind: "datetime" },
          { header: "Accrual completed", key: "accrued", kind: "datetime" },
          { header: "Reversed on", key: "reversed", kind: "datetime" },
        ],
        rows: rows.flatMap((r) =>
          r.periodsInRange.map((pp) => ({
            name: r.p.name,
            start: pp.periodStart,
            end: pp.periodEnd,
            rate: Number(pp.rateAnnual),
            share: Number(pp.investorSharePct),
            defaultShare: Number(pp.packageDefaultSharePct),
            status: plainWords(pp.status),
            published: pp.publishedAt,
            accrued: pp.accrualCompletedAt,
            reversed: pp.reversedAt,
          })),
        ),
      },
      {
        name: "Investments",
        detail: true,
        columns: [
          { header: "Investment", key: "ref", kind: "text", width: 14 },
          { header: "Investor", key: "investor", kind: "text", width: 30 },
          { header: "RFID", key: "rfid", kind: "text", width: 18 },
          { header: "Package", key: "package", kind: "text", width: 30 },
          { header: "Principal", key: "principal", kind: "money" },
          { header: "Starts", key: "start", kind: "date" },
          { header: "Matures", key: "maturity", kind: "date" },
          { header: "Signed return from %", key: "roiMin", kind: "percent" },
          { header: "Signed return to %", key: "roiMax", kind: "percent" },
          { header: "Status at the end", key: "status", kind: "text", width: 18 },
          { header: "Credited for periods ending in the period", key: "credited", kind: "money" },
        ],
        rows: standing.map((i) => ({
          ref: i.internalRef,
          investor: i.investor.fullName,
          rfid: i.investor.investorRfid ?? "",
          package: packageName.get(i.packageId) ?? "",
          principal: money(i.principal),
          start: i.startDate,
          maturity: i.maturityDate,
          roiMin: i.roiMinAnnual === null ? null : Number(i.roiMinAnnual),
          roiMax: i.roiMaxAnnual === null ? null : Number(i.roiMaxAnnual),
          status: plainWords(statusAt(i, endCutoff)),
          credited: money(creditedByInvestment.get(i.id) ?? ZERO),
        })),
      },
    ],
    pdf: {
      title: "Package Performance Report",
      subject: `Package performance report ${isoDay(period.start)} to ${isoDay(period.end)}`,
      intro: `Package performance from ${longDate(period.start)} to ${longDate(period.end)} (UTC), from the ledger and the profit periods ending in it. All amounts are in USD.`,
      details: [
        { label: "Period", value: `${longDate(period.start)} to ${longDate(period.end)}` },
        { label: "Capital locked at the end", value: usd(new Prisma.Decimal(total((r) => r.lockedEnd))) },
        { label: "Capital activated", value: usd(new Prisma.Decimal(total((r) => r.activatedCapital))) },
        { label: "Credited to investors", value: usd(new Prisma.Decimal(total((r) => r.credited))) },
        { label: "Payouts paid", value: usd(new Prisma.Decimal(total((r) => r.payouts))), bold: true },
      ],
      sections: [
        {
          kind: "table",
          heading: "By package",
          columns: [{ title: "Package", width: 30 }, { title: "Locked at end", width: 20, align: "right" }, { title: "Credited", width: 18, align: "right" }, { title: "Realised return", width: 16, align: "right" }, { title: "Payouts paid", width: 18, align: "right" }],
          rows: shown.map((r) => ({
            cells: [r.p.name, usd(new Prisma.Decimal(r.row.lockedEnd)), usd(new Prisma.Decimal(r.row.credited)), r.row.realised === null ? "None yet" : `${r.row.realised.toFixed(2)}% a year`, usd(new Prisma.Decimal(r.row.payouts))],
          })),
          emptyText: "No package had capital, activity or a profit period in the period.",
        },
      ],
      notes: ["The realised return is what investors were credited for the profit periods ending in the period, over the capital and days those periods covered, as a yearly rate. The Excel file holds the detail."],
      supportEmail: env.SUPPORT_EMAIL,
    },
  };
}
