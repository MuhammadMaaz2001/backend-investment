import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { PLATFORM_CURRENCY, PLATFORM_LEDGER_OWNER_ID } from "../../config/constants";
import { addDays, isoDay } from "../../payouts/cadence";
import { balancesAsOf, money, totalOf } from "../ledgerAsOf";
import type { GeneratedReport, ReportPeriod } from "../types";

/**
 * Airwallex reconciliation report: the deposits that arrived in the period and how each was reconciled, what the ledger says about the same money
 * (applied to investments, reversed by the bank), the suspense account at the end of the period and its movement, the reconciliations still needing a
 * person when the report is read, and the checks of our records against Airwallex's (open, or found in the period). No payer account detail.
 */

const ZERO = new Prisma.Decimal(0);

export async function generateReconciliation(period: ReportPeriod): Promise<GeneratedReport> {
  const endExclusive = addDays(period.end, 1);

  const deposits = await prisma.paymentTransaction.findMany({
    where: { direction: "inbound", createdAt: { gte: period.start, lt: endExclusive } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const reconciliations = await prisma.reconciliation.findMany({
    where: { paymentTransactionId: { in: deposits.map((d) => d.id) } },
    include: { investment: { select: { internalRef: true } } },
  });
  const recOf = new Map(reconciliations.map((r) => [r.paymentTransactionId, r]));
  const usdDeposits = deposits.filter((d) => d.currency === PLATFORM_CURRENCY);
  const total = (rows: typeof deposits) => rows.reduce((t, d) => t.plus(d.amount), ZERO);
  const fees = usdDeposits.reduce((t, d) => t.plus(d.fees ?? ZERO), ZERO);

  const [applied, reversed] = await Promise.all(
    (["deposit_received", "deposit_reversed"] as const).map(async (type) => {
      const r = await prisma.$queryRaw<{ amount: Prisma.Decimal | null }[]>`
        SELECT SUM(lp.amount) AS amount FROM ledger_postings lp
        JOIN ledger_accounts la ON la.id = lp.account_id JOIN ledger_transactions lt ON lt.id = lp.transaction_id
        WHERE lt.type = ${type} AND la.account_type = 'pending_deposit' AND la.owner_type = 'investor' AND la.currency = ${PLATFORM_CURRENCY}
          AND lp.direction = ${type === "deposit_received" ? "debit" : "credit"}::"LedgerDirection"
          AND lt.transaction_date >= ${period.start} AND lt.transaction_date < ${endExclusive}`;
      return new Prisma.Decimal(r[0]?.amount ?? 0);
    }),
  );

  const atEnd = await balancesAsOf(period.end);
  const suspenseEnd = totalOf(atEnd.filter((r) => r.ownerId === PLATFORM_LEDGER_OWNER_ID), "platform", "suspense");
  const before = await balancesAsOf(addDays(period.start, -1));
  const suspenseStart = totalOf(before.filter((r) => r.ownerId === PLATFORM_LEDGER_OWNER_ID), "platform", "suspense");

  const attention = await prisma.reconciliation.findMany({
    where: { status: { in: ["pending", "mismatched", "exception", "reversed_after_activation"] } },
    include: { paymentTransaction: { select: { airwallexRef: true, amount: true, currency: true, payerName: true, createdAt: true } }, investment: { select: { internalRef: true } } },
    orderBy: [{ id: "asc" }],
  });
  const findings = await prisma.reverseReconciliationFinding.findMany({
    where: { OR: [{ firstFoundAt: { gte: period.start, lt: endExclusive } }, { resolvedAt: null }] },
    orderBy: [{ firstFoundAt: "asc" }, { id: "asc" }],
  });

  const byStatus = new Map<string, { count: number; amount: Prisma.Decimal }>();
  for (const d of usdDeposits) {
    const status = recOf.get(d.id)?.status ?? "pending";
    const e = byStatus.get(status) ?? { count: 0, amount: ZERO };
    e.count += 1;
    e.amount = e.amount.plus(d.amount);
    byStatus.set(status, e);
  }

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
          { measure: "Deposits received (USD)", count: usdDeposits.length, amount: money(total(usdDeposits)) },
          { measure: "Deposits received in another currency (not counted in USD figures)", count: deposits.length - usdDeposits.length, amount: null },
          { measure: "Bank fees Airwallex reported on those deposits", count: null, amount: money(fees) },
          ...[...byStatus.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([status, e]) => ({ measure: `Deposits with reconciliation status: ${status.replace(/_/g, " ")}`, count: e.count, amount: money(e.amount) })),
          { measure: "Applied to investments, per the ledger (deposits received)", count: null, amount: money(applied) },
          { measure: "Reversed by the bank, per the ledger", count: null, amount: money(reversed) },
          { measure: "Money in suspense at the start of the period", count: null, amount: money(suspenseStart) },
          { measure: "Money in suspense at the end of the period", count: null, amount: money(suspenseEnd) },
          { measure: "Movement of the suspense account in the period", count: null, amount: money(suspenseEnd.minus(suspenseStart)) },
          { measure: "Reconciliations still needing a person when this report was read", count: attention.length, amount: money(attention.reduce((t, r) => t.plus(r.paymentTransaction.amount), ZERO)) },
          { measure: "Airwallex checks not yet resolved when this report was read", count: findings.filter((f) => !f.resolvedAt).length, amount: null },
        ],
      },
      {
        name: "Deposits",
        detail: true,
        columns: [
          { header: "Airwallex reference", key: "ref", kind: "text", width: 26 },
          { header: "Received", key: "createdAt", kind: "datetime" },
          { header: "Amount", key: "amount", kind: "money" },
          { header: "Currency", key: "currency", kind: "text", width: 10 },
          { header: "Bank fee", key: "fees", kind: "money" },
          { header: "Payer", key: "payer", kind: "text", width: 30 },
          { header: "Deposit status", key: "paymentStatus", kind: "text", width: 14 },
          { header: "Reconciliation", key: "status", kind: "text", width: 18 },
          { header: "Reason (if not matched)", key: "reason", kind: "text", width: 30 },
          { header: "Investment", key: "investment", kind: "text", width: 14 },
          { header: "Reconciled on", key: "reconciledAt", kind: "datetime" },
          { header: "Reversed on", key: "reversedAt", kind: "datetime" },
        ],
        rows: deposits.map((d) => {
          const r = recOf.get(d.id);
          return {
            ref: d.airwallexRef ?? (d.channel === "manual" ? "Recorded by hand" : ""),
            createdAt: d.createdAt,
            amount: money(d.amount),
            currency: d.currency,
            fees: d.fees ? money(d.fees) : null,
            payer: d.payerName ?? "",
            paymentStatus: d.status,
            status: r?.status ?? "pending",
            reason: r?.unmatchedReason ? r.unmatchedReason.replace(/_/g, " ") : "",
            investment: r?.investment?.internalRef ?? "",
            reconciledAt: r?.reconciledAt ?? null,
            reversedAt: r?.reversedAt ?? null,
          };
        }),
      },
      {
        name: "Needs a person",
        columns: [
          { header: "Airwallex reference", key: "ref", kind: "text", width: 26 },
          { header: "Received", key: "createdAt", kind: "datetime" },
          { header: "Amount", key: "amount", kind: "money" },
          { header: "Currency", key: "currency", kind: "text", width: 10 },
          { header: "Payer", key: "payer", kind: "text", width: 30 },
          { header: "Status", key: "status", kind: "text", width: 22 },
          { header: "Reason", key: "reason", kind: "text", width: 30 },
          { header: "Investment", key: "investment", kind: "text", width: 14 },
        ],
        rows: attention.map((r) => ({
          ref: r.paymentTransaction.airwallexRef ?? "",
          createdAt: r.paymentTransaction.createdAt,
          amount: money(r.paymentTransaction.amount),
          currency: r.paymentTransaction.currency,
          payer: r.paymentTransaction.payerName ?? "",
          status: r.status,
          reason: r.unmatchedReason ? r.unmatchedReason.replace(/_/g, " ") : "",
          investment: r.investment?.internalRef ?? "",
        })),
      },
      {
        name: "Airwallex checks",
        columns: [
          { header: "Kind", key: "kind", kind: "text", width: 30 },
          { header: "Airwallex id", key: "airwallexId", kind: "text", width: 30 },
          { header: "Our status", key: "ourStatus", kind: "text", width: 16 },
          { header: "Airwallex status", key: "theirStatus", kind: "text", width: 16 },
          { header: "Our amount", key: "ourAmount", kind: "money" },
          { header: "Airwallex amount", key: "theirAmount", kind: "money" },
          { header: "First found", key: "firstFoundAt", kind: "datetime" },
          { header: "Resolved", key: "resolvedAt", kind: "datetime" },
        ],
        rows: findings.map((f) => ({
          kind: f.kind.replace(/_/g, " "),
          airwallexId: f.airwallexId,
          ourStatus: f.ourStatus ?? "",
          theirStatus: f.airwallexStatus ?? "",
          ourAmount: f.ourAmount ? money(f.ourAmount) : null,
          theirAmount: f.airwallexAmount ? money(f.airwallexAmount) : null,
          firstFoundAt: f.firstFoundAt,
          resolvedAt: f.resolvedAt,
        })),
      },
    ],
  };
}
