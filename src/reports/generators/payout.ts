import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { addDays, isoDay } from "../../payouts/cadence";
import { money } from "../ledgerAsOf";
import type { GeneratedReport, ReportPeriod } from "../types";

/**
 * Payout report: the payout lines PAID in the period (by their paid date), what each investor was paid for which days, and the lines still open (not
 * paid, not cancelled) as they stand when the report is read. The totals carry the figure the LEDGER holds for the same payouts (the debit to
 * profit_payable of the entry that paid each), so the report and the books can be seen to agree. No bank detail, no email address.
 */

const ZERO = new Prisma.Decimal(0);

export async function generatePayout(period: ReportPeriod): Promise<GeneratedReport> {
  const include = { investment: { select: { internalRef: true, package: { select: { name: true } }, investor: { select: { fullName: true, investorRfid: true } } } }, batch: { select: { reference: true } } } as const;
  const paid = await prisma.payout.findMany({ where: { status: "paid", paidDate: { gte: period.start, lte: period.end } }, include, orderBy: [{ paidDate: "asc" }, { id: "asc" }] });
  const open = await prisma.payout.findMany({ where: { status: { notIn: ["paid", "cancelled"] }, createdAt: { lt: addDays(period.end, 1) } }, include, orderBy: [{ cadenceEnd: "asc" }, { id: "asc" }] });

  const sum = (rows: { grossAmount: Prisma.Decimal; taxWithheld: Prisma.Decimal; netAmount: Prisma.Decimal }[]) => ({
    gross: rows.reduce((t, r) => t.plus(r.grossAmount), ZERO),
    tax: rows.reduce((t, r) => t.plus(r.taxWithheld), ZERO),
    net: rows.reduce((t, r) => t.plus(r.netAmount), ZERO),
  });
  const paidTotals = sum(paid);
  const openTotals = sum(open);

  const ledgerIds = paid.map((p) => p.ledgerTransactionId).filter((id): id is string => Boolean(id));
  const ledger = ledgerIds.length
    ? await prisma.$queryRaw<{ amount: Prisma.Decimal | null }[]>`
        SELECT SUM(lp.amount) AS amount FROM ledger_postings lp JOIN ledger_accounts la ON la.id = lp.account_id
        WHERE lp.transaction_id = ANY(${ledgerIds}::uuid[]) AND la.account_type = 'profit_payable' AND la.owner_type = 'investor' AND lp.direction = 'debit'`
    : [{ amount: null }];
  const ledgerPaid = new Prisma.Decimal(ledger[0]?.amount ?? 0);

  const row = (p: (typeof paid)[number]) => ({
    reference: p.id.slice(0, 8).toUpperCase(),
    investor: p.investment.investor.fullName,
    rfid: p.investment.investor.investorRfid ?? "",
    investment: p.investment.internalRef,
    package: p.investment.package.name,
    batch: p.batch?.reference ?? "",
    coveredFrom: p.coveredFrom,
    coveredThrough: p.coveredThrough,
    final: p.isFinal ? "Yes" : "No",
    gross: money(p.grossAmount),
    tax: money(p.taxWithheld),
    net: money(p.netAmount),
    status: p.status,
    paidDate: p.paidDate,
  });
  const columns = [
    { header: "Line", key: "reference", kind: "text" as const, width: 12 },
    { header: "Investor", key: "investor", kind: "text" as const, width: 30 },
    { header: "RFID", key: "rfid", kind: "text" as const, width: 18 },
    { header: "Investment", key: "investment", kind: "text" as const, width: 14 },
    { header: "Package", key: "package", kind: "text" as const, width: 30 },
    { header: "Batch", key: "batch", kind: "text" as const, width: 20 },
    { header: "Covered from", key: "coveredFrom", kind: "date" as const },
    { header: "Covered through", key: "coveredThrough", kind: "date" as const },
    { header: "Final payout", key: "final", kind: "text" as const, width: 12 },
    { header: "Gross", key: "gross", kind: "money" as const },
    { header: "Tax withheld", key: "tax", kind: "money" as const },
    { header: "Net", key: "net", kind: "money" as const },
    { header: "Status", key: "status", kind: "text" as const, width: 14 },
    { header: "Paid on", key: "paidDate", kind: "date" as const },
  ];

  return {
    sheets: [
      {
        name: "Summary",
        columns: [
          { header: "Measure", key: "measure", kind: "text", width: 60 },
          { header: "Count", key: "count", kind: "int" },
          { header: "Amount (USD)", key: "amount", kind: "money" },
        ],
        rows: [
          { measure: `Period ${isoDay(period.start)} to ${isoDay(period.end)}`, count: null, amount: null },
          { measure: "Paid in the period: gross", count: paid.length, amount: money(paidTotals.gross) },
          { measure: "Paid in the period: tax withheld", count: null, amount: money(paidTotals.tax) },
          { measure: "Paid in the period: net", count: paid.length, amount: money(paidTotals.net) },
          { measure: "The same payouts per the ledger (debit to profit payable)", count: ledgerIds.length, amount: money(ledgerPaid) },
          { measure: "Still open when this report was read (not paid, not cancelled): net", count: open.length, amount: money(openTotals.net) },
        ],
      },
      { name: "Paid", detail: true, columns, rows: paid.map(row) },
      { name: "Open lines", columns: columns.filter((c) => c.key !== "paidDate"), rows: open.map(row) },
    ],
  };
}
