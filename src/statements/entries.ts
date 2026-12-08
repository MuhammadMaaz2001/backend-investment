import { Prisma } from "../generated/prisma/client";
import type { LedgerAccountType, LedgerDirection, LedgerOwnerType } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { PLATFORM_LEDGER_OWNER_ID } from "../config/constants";
import { addDays } from "../payouts/cadence";
import { BRAND } from "../config/brand";

/**
 * The cash entries of an account statement, read from ledger postings and nothing else, so it reconciles with the ledger
 * by construction. Each entry is one ledger transaction that moved the investor's money, and its amount is read from the
 * posting that carries the cash:
 *
 *   deposit_received            DR the investor's pending_deposit            Deposit received
 *   deposit_reversed            CR the investor's pending_deposit            Deposit reversed by the bank
 *   shortfall_absorbed          DR the investor's pending_deposit            Bank charges covered by the company
 *   investment_activation       CR the investor's locked_principal           Capital deployed (activation)
 *   refund_sent / _returned     the investor's pending_deposit (a refund of a funded investment) or the platform's
 *                               suspense (the excess of an overpayment, which was settled at activation)
 *   payout_paid / _returned     DR / CR the investor's profit_payable        Payout paid to the investor
 *   withdrawal_paid / _returned DR / CR the investor's pending_withdrawal    Principal withdrawn to the investor's bank (a reinvestment moves no cash and is not an entry)
 *
 * Profit is never an entry: nothing accrued and not yet paid, no period's result, no the company figure. Deposits, the
 * charges the company covered and the activation add up (and an overpaid investment's excess leaves as its refund).
 * A refund of a deposit that was held aside with no investor is not the investor's money and is not here.
 */

export type EntryKind = "deposit" | "deposit_reversed" | "charges_covered" | "activation" | "refund" | "refund_returned" | "payout" | "payout_returned" | "withdrawal" | "withdrawal_returned";
export type EntrySection = "capital" | "payouts" | "withdrawals";

export interface Leg {
  kind: EntryKind;
  section: EntrySection;
  label: string;
  /** +1: adds to the section's net, -1: takes from it. */
  sign: 1 | -1;
}

export const LEGS: Record<string, Leg> = {
  deposit_received: { kind: "deposit", section: "capital", label: "Deposit received", sign: 1 },
  deposit_reversed: { kind: "deposit_reversed", section: "capital", label: "Deposit reversed by the bank", sign: -1 },
  shortfall_absorbed: { kind: "charges_covered", section: "capital", label: `Bank charges covered by ${BRAND.company}`, sign: 1 },
  investment_activation: { kind: "activation", section: "capital", label: "Capital deployed into your investment", sign: -1 },
  refund_sent: { kind: "refund", section: "capital", label: "Refund sent to you", sign: -1 },
  refund_returned: { kind: "refund_returned", section: "capital", label: "Refund returned by the bank", sign: 1 },
  payout_paid: { kind: "payout", section: "payouts", label: "Payout paid to you", sign: 1 },
  payout_returned: { kind: "payout_returned", section: "payouts", label: "Payout returned by the bank", sign: -1 },
  withdrawal_paid: { kind: "withdrawal", section: "withdrawals", label: "Principal withdrawn to your bank", sign: 1 },
  withdrawal_returned: { kind: "withdrawal_returned", section: "withdrawals", label: "Withdrawal returned by the bank", sign: -1 },
};

interface PostingSpec {
  ownerType: LedgerOwnerType;
  accountType: LedgerAccountType;
  direction: LedgerDirection;
}

/** Which posting of a transaction carries the cash for the investor. */
function cashPosting(type: string, refundSource: string | null): PostingSpec {
  switch (type) {
    case "deposit_received":
    case "shortfall_absorbed":
      return { ownerType: "investor", accountType: "pending_deposit", direction: "debit" };
    case "deposit_reversed":
      return { ownerType: "investor", accountType: "pending_deposit", direction: "credit" };
    case "investment_activation":
      return { ownerType: "investor", accountType: "locked_principal", direction: "credit" };
    case "payout_paid":
      return { ownerType: "investor", accountType: "profit_payable", direction: "debit" };
    case "payout_returned":
      return { ownerType: "investor", accountType: "profit_payable", direction: "credit" };
    case "withdrawal_paid":
      return { ownerType: "investor", accountType: "pending_withdrawal", direction: "debit" };
    case "withdrawal_returned":
      return { ownerType: "investor", accountType: "pending_withdrawal", direction: "credit" };
    case "refund_sent":
      return refundSource === "overpayment"
        ? { ownerType: "platform", accountType: "suspense", direction: "credit" }
        : { ownerType: "investor", accountType: "pending_deposit", direction: "credit" };
    default: // refund_returned: the mirror of refund_sent
      return refundSource === "overpayment"
        ? { ownerType: "platform", accountType: "suspense", direction: "debit" }
        : { ownerType: "investor", accountType: "pending_deposit", direction: "debit" };
  }
}

export interface CashEntry {
  at: Date;
  kind: EntryKind;
  section: EntrySection;
  label: string;
  /** Always positive. */
  amount: Prisma.Decimal;
  /** The amount with the sign it has in its section: money added (+) or taken away (-). */
  signedAmount: Prisma.Decimal;
  investmentId: string | null;
  internalRef: string | null;
  /** The ledger transaction it was read from. */
  ledgerTransactionId: string;
}

export interface StatementTotals {
  deposits: string;
  depositsReversed: string;
  chargesCovered: string;
  deployed: string;
  refunds: string;
  refundsReturned: string;
  payouts: string;
  payoutsReturned: string;
  withdrawals: string;
  withdrawalsReturned: string;
  /** deposits + charges covered + refunds returned - deposits reversed - deployed - refunds: what is still to be deployed or refunded. */
  capitalNet: string;
  /** payouts paid - payouts returned. */
  payoutsNet: string;
  /** principal withdrawn - withdrawals returned. */
  withdrawalsNet: string;
}

export interface CashStatement {
  entries: CashEntry[];
  totals: StatementTotals;
}

const ZERO = new Prisma.Decimal(0);

export async function loadCashStatement(investorId: string, window: { from: Date; to: Date; investmentId?: string }): Promise<CashStatement> {
  const start = window.from;
  const endExclusive = addDays(window.to, 1);

  const investments = await prisma.investment.findMany({
    where: { investorId, ...(window.investmentId ? { id: window.investmentId } : {}) },
    select: { id: true, internalRef: true },
  });
  const refOf = new Map(investments.map((i) => [i.id, i.internalRef]));
  const investmentIds = investments.map((i) => i.id);
  if (investmentIds.length === 0) return { entries: [], totals: totalsOf([]) };

  const payouts = await prisma.payout.findMany({ where: { investmentId: { in: investmentIds } }, select: { id: true, investmentId: true } });
  const withdrawals = await prisma.withdrawal.findMany({ where: { investmentId: { in: investmentIds } }, select: { id: true, investmentId: true } });
  const withdrawalInvestment = new Map(withdrawals.map((w) => [w.id, w.investmentId]));
  const refunds = await prisma.refund.findMany({
    where: { investorId, investmentId: { in: investmentIds }, source: { in: ["investment", "overpayment"] } },
    select: { id: true, investmentId: true, source: true },
  });
  const payoutInvestment = new Map(payouts.map((p) => [p.id, p.investmentId]));
  const refundInfo = new Map(refunds.map((r) => [r.id, r]));

  const transactions = await prisma.ledgerTransaction.findMany({
    where: {
      transactionDate: { gte: start, lt: endExclusive },
      OR: [
        { sourceType: "investment", sourceId: { in: investmentIds }, type: { in: ["deposit_received", "deposit_reversed", "shortfall_absorbed", "investment_activation"] } },
        ...(payouts.length > 0 ? [{ sourceType: "payout" as const, sourceId: { in: payouts.map((p) => p.id) }, type: { in: ["payout_paid", "payout_returned"] } }] : []),
        ...(withdrawals.length > 0 ? [{ sourceType: "withdrawal" as const, sourceId: { in: withdrawals.map((w) => w.id) }, type: { in: ["withdrawal_paid", "withdrawal_returned"] } }] : []),
        ...(refunds.length > 0 ? [{ sourceType: "refund" as const, sourceId: { in: refunds.map((r) => r.id) }, type: { in: ["refund_sent", "refund_returned"] } }] : []),
      ],
    },
    include: { postings: { include: { account: { select: { ownerType: true, ownerId: true, accountType: true } } } } },
    orderBy: [{ transactionDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });

  const entries: CashEntry[] = [];
  for (const tx of transactions) {
    const leg = LEGS[tx.type];
    if (!leg || !tx.sourceId) continue;
    const refund = tx.sourceType === "refund" ? refundInfo.get(tx.sourceId) : undefined;
    const investmentId = tx.sourceType === "investment" ? tx.sourceId : tx.sourceType === "payout" ? (payoutInvestment.get(tx.sourceId) ?? null) : tx.sourceType === "withdrawal" ? (withdrawalInvestment.get(tx.sourceId) ?? null) : (refund?.investmentId ?? null);
    const spec = cashPosting(tx.type, refund?.source ?? null);
    const owner = spec.ownerType === "platform" ? PLATFORM_LEDGER_OWNER_ID : investorId;
    const amount = tx.postings
      .filter((p) => p.account.ownerType === spec.ownerType && p.account.ownerId === owner && p.account.accountType === spec.accountType && p.direction === spec.direction)
      .reduce((t, p) => t.plus(p.amount), ZERO);
    if (amount.isZero()) continue;
    entries.push({
      at: tx.transactionDate,
      kind: leg.kind,
      section: leg.section,
      label: leg.label,
      amount,
      signedAmount: leg.sign === 1 ? amount : amount.neg(),
      investmentId,
      internalRef: investmentId ? (refOf.get(investmentId) ?? null) : null,
      ledgerTransactionId: tx.id,
    });
  }
  return { entries, totals: totalsOf(entries) };
}

export function totalsOf(entries: CashEntry[]): StatementTotals {
  const sum = (kind: EntryKind) => entries.filter((e) => e.kind === kind).reduce((t, e) => t.plus(e.amount), ZERO);
  const deposits = sum("deposit");
  const depositsReversed = sum("deposit_reversed");
  const chargesCovered = sum("charges_covered");
  const deployed = sum("activation");
  const refunds = sum("refund");
  const refundsReturned = sum("refund_returned");
  const payouts = sum("payout");
  const payoutsReturned = sum("payout_returned");
  const withdrawals = sum("withdrawal");
  const withdrawalsReturned = sum("withdrawal_returned");
  const f = (d: Prisma.Decimal) => d.toFixed(2);
  return {
    deposits: f(deposits),
    depositsReversed: f(depositsReversed),
    chargesCovered: f(chargesCovered),
    deployed: f(deployed),
    refunds: f(refunds),
    refundsReturned: f(refundsReturned),
    payouts: f(payouts),
    payoutsReturned: f(payoutsReturned),
    capitalNet: f(deposits.plus(chargesCovered).plus(refundsReturned).minus(depositsReversed).minus(deployed).minus(refunds)),
    payoutsNet: f(payouts.minus(payoutsReturned)),
    withdrawals: f(withdrawals),
    withdrawalsReturned: f(withdrawalsReturned),
    withdrawalsNet: f(withdrawals.minus(withdrawalsReturned)),
  };
}
