import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { addDays, isoDay } from "../../payouts/cadence";
import { balancesAsOf, money } from "../ledgerAsOf";
import type { GeneratedReport, ReportPeriod } from "../types";

/**
 * Commission report: per agent, what was recorded, paid and taken back in the period, what is owed at the end of it (read from the ledger's agent
 * commission_payable accounts as of that day, so a past period reproduces), the debts agents owe after a paid commission was taken back, and one row
 * per commission recorded in the period. Names and RFIDs, never an email address or a bank detail.
 */

const ZERO = new Prisma.Decimal(0);

export async function generateCommission(period: ReportPeriod): Promise<GeneratedReport> {
  const endExclusive = addDays(period.end, 1);
  const within = { gte: period.start, lt: endExclusive };

  const [recorded, paid, clawed, debtsOpened, debtsRecovered, debtsWrittenOff, agents, balances] = await Promise.all([
    prisma.commission.findMany({
      where: { createdAt: within },
      include: { agent: { select: { agentCode: true } }, investor: { select: { fullName: true, investorRfid: true } }, investment: { select: { internalRef: true } } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    prisma.commission.findMany({ where: { paidAt: within }, select: { agentId: true, amount: true } }),
    prisma.commission.findMany({ where: { clawedBackAt: within }, select: { agentId: true, amount: true } }),
    prisma.commissionDebt.findMany({ where: { createdAt: within }, select: { agentId: true, amount: true } }),
    prisma.commissionDebtOffset.findMany({ where: { createdAt: within }, select: { amount: true, debt: { select: { agentId: true } } } }),
    prisma.commissionDebt.findMany({ where: { status: "written_off", updatedAt: within }, select: { agentId: true, amount: true, recoveredAmount: true } }),
    prisma.agentProfile.findMany({ select: { id: true, agentCode: true, user: { select: { displayName: true } } }, orderBy: { agentCode: "asc" } }),
    balancesAsOf(period.end),
  ]);

  const payableAtEnd = new Map<string, Prisma.Decimal>();
  for (const b of balances) if (b.ownerType === "agent" && b.accountType === "commission_payable") payableAtEnd.set(b.ownerId, b.balance);
  const sumBy = <T>(rows: T[], agentId: string, agentOf: (r: T) => string, amountOf: (r: T) => Prisma.Decimal) => rows.filter((r) => agentOf(r) === agentId).reduce((t, r) => t.plus(amountOf(r)), ZERO);

  const perAgent = agents
    .map((a) => ({
      code: a.agentCode,
      name: a.user.displayName ?? "",
      recorded: sumBy(recorded, a.id, (r) => r.agentId, (r) => r.amount),
      recordedCount: recorded.filter((r) => r.agentId === a.id).length,
      paid: sumBy(paid, a.id, (r) => r.agentId, (r) => r.amount),
      clawed: sumBy(clawed, a.id, (r) => r.agentId, (r) => r.amount),
      debtsOpened: sumBy(debtsOpened, a.id, (r) => r.agentId, (r) => r.amount),
      recovered: sumBy(debtsRecovered, a.id, (r) => r.debt.agentId, (r) => r.amount),
      writtenOff: sumBy(debtsWrittenOff, a.id, (r) => r.agentId, (r) => r.amount.minus(r.recoveredAmount)),
      payable: payableAtEnd.get(a.id) ?? ZERO,
    }))
    .filter((r) => [r.recorded, r.paid, r.clawed, r.debtsOpened, r.recovered, r.writtenOff, r.payable].some((v) => !v.isZero()) || r.recordedCount > 0);

  const sum = (pick: (r: (typeof perAgent)[number]) => Prisma.Decimal) => perAgent.reduce((t, r) => t.plus(pick(r)), ZERO);

  return {
    sheets: [
      {
        name: "Summary",
        columns: [
          { header: "Measure", key: "measure", kind: "text", width: 66 },
          { header: "Amount (USD)", key: "amount", kind: "money" },
        ],
        rows: [
          { measure: `Period ${isoDay(period.start)} to ${isoDay(period.end)}`, amount: null },
          { measure: "Commission recorded in the period", amount: money(sum((r) => r.recorded)) },
          { measure: "Commission paid in the period", amount: money(sum((r) => r.paid)) },
          { measure: "Commission taken back in the period", amount: money(sum((r) => r.clawed)) },
          { measure: "Owed to agents at the end of the period, per the ledger (commission payable)", amount: money(sum((r) => r.payable)) },
          { measure: "Debts opened by commission taken back after it was paid", amount: money(sum((r) => r.debtsOpened)) },
          { measure: "Debts recovered from agents' later payments", amount: money(sum((r) => r.recovered)) },
          { measure: "Debts written off", amount: money(sum((r) => r.writtenOff)) },
        ],
      },
      {
        name: "By agent",
        columns: [
          { header: "Agent code", key: "code", kind: "text", width: 14 },
          { header: "Agent", key: "name", kind: "text", width: 30 },
          { header: "Commissions recorded", key: "recordedCount", kind: "int" },
          { header: "Recorded", key: "recorded", kind: "money" },
          { header: "Paid", key: "paid", kind: "money" },
          { header: "Taken back", key: "clawed", kind: "money" },
          { header: "Owed at period end", key: "payable", kind: "money" },
          { header: "Debts opened", key: "debtsOpened", kind: "money" },
          { header: "Debts recovered", key: "recovered", kind: "money" },
          { header: "Debts written off", key: "writtenOff", kind: "money" },
        ],
        rows: perAgent.map((r) => ({ code: r.code, name: r.name, recordedCount: r.recordedCount, recorded: money(r.recorded), paid: money(r.paid), clawed: money(r.clawed), payable: money(r.payable), debtsOpened: money(r.debtsOpened), recovered: money(r.recovered), writtenOff: money(r.writtenOff) })),
      },
      {
        name: "Commissions",
        detail: true,
        columns: [
          { header: "Agent code", key: "code", kind: "text", width: 14 },
          { header: "Investor", key: "investor", kind: "text", width: 30 },
          { header: "RFID", key: "rfid", kind: "text", width: 18 },
          { header: "Investment", key: "investment", kind: "text", width: 14 },
          { header: "Recorded on", key: "createdAt", kind: "datetime" },
          { header: "Capital", key: "base", kind: "money" },
          { header: "Rate %", key: "rate", kind: "percent" },
          { header: "Commission", key: "amount", kind: "money" },
          { header: "Status now", key: "status", kind: "text", width: 16 },
          { header: "Payable from", key: "payableFrom", kind: "date" },
          { header: "Clawback until", key: "clawbackUntil", kind: "date" },
        ],
        rows: recorded.map((c) => ({
          code: c.agent.agentCode,
          investor: c.investor.fullName,
          rfid: c.investor.investorRfid ?? "",
          investment: c.investment.internalRef,
          createdAt: c.createdAt,
          base: money(c.baseAmount),
          rate: Number(c.rate),
          amount: money(c.amount),
          status: c.status,
          payableFrom: c.payableFrom,
          clawbackUntil: c.clawbackUntil,
        })),
      },
    ],
  };
}
