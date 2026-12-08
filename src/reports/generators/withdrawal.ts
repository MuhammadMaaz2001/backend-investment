import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { resolveActors } from "../../lib/actors";
import { addDays, isoDay } from "../../payouts/cadence";
import { money } from "../ledgerAsOf";
import { actorName, plainWords } from "../labels";
import type { Column, GeneratedReport, ReportPeriod } from "../types";

/**
 * Withdrawal report: what was asked for, approved, paid and returned in the period, with the ledger's figure for the withdrawals paid (the debit to
 * pending_withdrawal of the entry that paid each), the withdrawals still open as they stand when the report is read, and the settlements made in the
 * period. Names and RFIDs; never a bank detail (not even the approved destination's reference) and no free text: a hold note, an advance reason and
 * a deduction note are left out.
 */

const ZERO = new Prisma.Decimal(0);
const sum = (rows: { amount: Prisma.Decimal }[]) => rows.reduce((t, r) => t.plus(r.amount), ZERO);

export async function generateWithdrawal(period: ReportPeriod): Promise<GeneratedReport> {
  const endExclusive = addDays(period.end, 1);
  const days = { gte: period.start, lte: period.end };
  const include = {
    investment: { select: { internalRef: true, package: { select: { name: true } } } },
    investor: { select: { fullName: true, investorRfid: true } },
    settlement: { select: { kind: true } },
  } as const;

  const [requested, approved, paid, returned, open, settlements] = await Promise.all([
    prisma.withdrawal.findMany({ where: { OR: [{ requestedDate: days }, { requestedDate: null, createdAt: { gte: period.start, lt: endExclusive } }] }, select: { amount: true } }),
    prisma.withdrawal.findMany({ where: { approvedDate: days }, select: { amount: true } }),
    prisma.withdrawal.findMany({ where: { status: "paid", paidDate: days }, include, orderBy: [{ paidDate: "asc" }, { id: "asc" }] }),
    prisma.withdrawal.findMany({ where: { returnedAt: { gte: period.start, lt: endExclusive } }, select: { amount: true } }),
    prisma.withdrawal.findMany({ where: { status: { notIn: ["paid", "rejected", "cancelled"] }, createdAt: { lt: endExclusive } }, include, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    prisma.maturitySettlement.findMany({
      where: { status: "settled", settledAt: { gte: period.start, lt: endExclusive } },
      include: { investment: { select: { id: true, internalRef: true, package: { select: { name: true } } } }, investor: { select: { fullName: true, investorRfid: true } }, deductions: { select: { category: true, amount: true } }, withdrawals: { select: { status: true, amount: true } } },
      orderBy: [{ settledAt: "asc" }, { id: "asc" }],
    }),
  ]);

  const ledgerIds = paid.map((w) => w.ledgerTransactionId).filter((id): id is string => Boolean(id));
  const ledger = ledgerIds.length
    ? await prisma.$queryRaw<{ amount: Prisma.Decimal | null }[]>`
        SELECT SUM(lp.amount) AS amount FROM ledger_postings lp JOIN ledger_accounts la ON la.id = lp.account_id
        WHERE lp.transaction_id = ANY(${ledgerIds}::uuid[]) AND la.account_type = 'pending_withdrawal' AND la.owner_type = 'investor' AND lp.direction = 'debit'`
    : [{ amount: null }];
  const ledgerPaid = new Prisma.Decimal(ledger[0]?.amount ?? 0);

  const reinvested = settlements.length
    ? await prisma.investment.groupBy({
        by: ["reinvestedFromInvestmentId"],
        where: { reinvestedFromInvestmentId: { in: settlements.map((s) => s.investment.id) }, status: { in: ["active", "matured", "withdrawn"] } },
        _sum: { principal: true },
      })
    : [];
  const reinvestedOf = new Map(reinvested.map((r) => [r.reinvestedFromInvestmentId, r._sum.principal ?? ZERO]));
  const actors = await resolveActors(prisma, open.map((w) => w.heldBy));

  const held = open.filter((w) => w.status === "held");
  const failed = open.filter((w) => w.status === "failed");

  const base = (w: (typeof paid)[number]) => ({
    reference: w.id.slice(0, 8).toUpperCase(),
    investor: w.investor.fullName,
    rfid: w.investor.investorRfid ?? "",
    investment: w.investment.internalRef,
    package: w.investment.package.name,
    settlementKind: plainWords(w.settlement.kind),
    kind: plainWords(w.kind),
    amount: money(w.amount),
    requestedDate: w.requestedDate ?? w.createdAt,
    approvedDate: w.approvedDate,
  });
  const common: Column[] = [
    { header: "Withdrawal", key: "reference", kind: "text", width: 12 },
    { header: "Investor", key: "investor", kind: "text", width: 30 },
    { header: "RFID", key: "rfid", kind: "text", width: 18 },
    { header: "Investment", key: "investment", kind: "text", width: 14 },
    { header: "Package", key: "package", kind: "text", width: 30 },
    { header: "Maturity or early exit", key: "settlementKind", kind: "text", width: 20 },
    { header: "Profit or principal", key: "kind", kind: "text", width: 16 },
    { header: "Amount", key: "amount", kind: "money" },
    { header: "Requested on", key: "requestedDate", kind: "date" },
    { header: "Approved on", key: "approvedDate", kind: "date" },
  ];

  return {
    sheets: [
      {
        name: "Summary",
        columns: [
          { header: "Measure", key: "measure", kind: "text", width: 66 },
          { header: "Count", key: "count", kind: "int" },
          { header: "Amount (USD)", key: "amount", kind: "money" },
        ],
        rows: [
          { measure: `Period ${isoDay(period.start)} to ${isoDay(period.end)}`, count: null, amount: null },
          { measure: "Withdrawals asked for in the period", count: requested.length, amount: money(sum(requested)) },
          { measure: "Withdrawals approved in the period", count: approved.length, amount: money(sum(approved)) },
          { measure: "Withdrawals paid in the period", count: paid.length, amount: money(sum(paid)) },
          { measure: "The same withdrawals per the ledger (debit to pending withdrawal)", count: ledgerIds.length, amount: money(ledgerPaid) },
          { measure: "Withdrawals returned by the bank in the period", count: returned.length, amount: money(sum(returned)) },
          { measure: "Still open when this report was read (not paid, rejected or cancelled)", count: open.length, amount: money(sum(open)) },
          { measure: "Of those, held when this report was read", count: held.length, amount: money(sum(held)) },
          { measure: "Of those, failed when this report was read", count: failed.length, amount: money(sum(failed)) },
          { measure: "Settlements made in the period: amount due", count: settlements.length, amount: money(settlements.reduce((t, s) => t.plus(s.amountDue), ZERO)) },
        ],
      },
      {
        name: "Paid",
        detail: true,
        columns: [...common, { header: "Paid on", key: "paidDate", kind: "date" }],
        rows: paid.map((w) => ({ ...base(w), paidDate: w.paidDate })),
      },
      {
        name: "Open",
        columns: [
          ...common,
          { header: "Status now", key: "status", kind: "text", width: 18 },
          { header: "Hold reason", key: "heldReason", kind: "text", width: 26 },
          { header: "Reason the investor sees", key: "investorReason", kind: "text", width: 26 },
          { header: "Held since", key: "heldAt", kind: "datetime" },
          { header: "Held by", key: "heldBy", kind: "text", width: 24 },
          { header: "Returned by the bank on", key: "returnedAt", kind: "datetime" },
        ],
        rows: open.map((w) => ({
          ...base(w),
          status: plainWords(w.status),
          heldReason: plainWords(w.heldReason),
          investorReason: plainWords(w.heldInvestorReason),
          heldAt: w.heldAt,
          heldBy: actorName(w.heldBy, actors),
          returnedAt: w.returnedAt,
        })),
      },
      {
        name: "Settlements",
        columns: [
          { header: "Investor", key: "investor", kind: "text", width: 30 },
          { header: "RFID", key: "rfid", kind: "text", width: 18 },
          { header: "Investment", key: "investment", kind: "text", width: 14 },
          { header: "Package", key: "package", kind: "text", width: 30 },
          { header: "Maturity or early exit", key: "kind", kind: "text", width: 20 },
          { header: "Settled on", key: "settledAt", kind: "datetime" },
          { header: "Principal unlocked", key: "principal", kind: "money" },
          { header: "Advance deducted", key: "advanceDeducted", kind: "money" },
          { header: "Exit deductions", key: "exitDeductions", kind: "money" },
          { header: "Exit deductions by category", key: "byCategory", kind: "text", width: 50 },
          { header: "Amount due", key: "amountDue", kind: "money" },
          { header: "Withdrawn so far", key: "withdrawn", kind: "money" },
          { header: "Reinvested", key: "reinvested", kind: "money" },
        ],
        rows: settlements.map((s) => {
          const byCategory = new Map<string, Prisma.Decimal>();
          for (const d of s.deductions) byCategory.set(d.category, (byCategory.get(d.category) ?? ZERO).plus(d.amount));
          return {
            investor: s.investor.fullName,
            rfid: s.investor.investorRfid ?? "",
            investment: s.investment.internalRef,
            package: s.investment.package.name,
            kind: plainWords(s.kind),
            settledAt: s.settledAt,
            principal: money(s.principalUnlocked),
            advanceDeducted: money(s.advanceDeducted),
            exitDeductions: money(s.exitDeductionsTotal),
            byCategory: [...byCategory].map(([c, a]) => `${plainWords(c)} ${a.toFixed(2)}`).join("; "),
            amountDue: money(s.amountDue),
            withdrawn: money(sum(s.withdrawals.filter((w) => w.status === "paid"))),
            reinvested: money(reinvestedOf.get(s.investment.id) ?? ZERO),
          };
        }),
      },
    ],
  };
}
