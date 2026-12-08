import { Prisma } from "../generated/prisma/client";
import { INVESTMENT_STATUSES_NOT_BLOCKING_CLOSURE } from "../config/constants";
import { BRAND } from "../config/brand";

/**
 * What stands between an investor's account and its closing, read FRESH from the records (the admin's screen and the approval both
 * call this; the approval calls it inside its own transaction). Closing never deletes anything, but an account cannot be closed while
 * the company still has something to do for the investor or the investor for the company:
 *   - an investment that is not finished (anything but a draft, cancelled, funding-reversed or withdrawn one),
 *   - money owed either way: any non-zero balance in the investor's own ledger accounts,
 *   - a refund, a payout line or a withdrawal still in flight.
 * Every message is written for the admin reading it: what it is and what to do, never an internal name.
 */

export type ClosureBlockerKind = "investment_not_closed" | "money_owed" | "pending_refund" | "pending_payout" | "pending_withdrawal";

export interface ClosureBlocker {
  kind: ClosureBlockerKind;
  message: string;
  investmentId: string | null;
  internalRef: string | null;
  recordId: string | null;
  status: string | null;
  amount: string | null;
  owed: "to_investor" | "by_investor" | null;
  ledgerAccount: string | null;
}

type Db = Prisma.TransactionClient;

// The investor's own ledger accounts that can hold money. profit_paid is a running total kept for reporting, never a balance owed.
const OWED_ACCOUNTS = ["pending_deposit", "principal", "locked_principal", "profit_accrued", "profit_payable", "withdrawable", "pending_withdrawal"] as const;
const ACCOUNT_WORDS: Record<(typeof OWED_ACCOUNTS)[number], string> = {
  pending_deposit: "money received and not yet put to work",
  principal: "the investor's principal",
  locked_principal: "capital locked in an investment",
  profit_accrued: "profit earned and not yet due",
  profit_payable: "profit that is due and unpaid",
  withdrawable: "money the investor can withdraw",
  pending_withdrawal: "a withdrawal in progress",
};
const usd = (value: Prisma.Decimal) => `$${value.abs().toFixed(2)}`;

// Refunds and payout lines that are still moving. rejected/cancelled/completed/returned and paid/cancelled are over.
const OPEN_REFUND_STATUSES = ["pending_approval", "queued", "failed", "sent"] as const;
const OPEN_PAYOUT_STATUSES = ["scheduled", "pending_approval", "approved", "held", "sent", "failed"] as const;
// Everything but paid, rejected and cancelled is still in flight: waiting for approval, approved and unsent, sent, failed (an admin must retry or cancel it) or held.
const OPEN_WITHDRAWAL_STATUSES = ["pending_approval", "approved", "sent", "failed", "held"] as const;

export async function findClosureBlockers(tx: Db, investorId: string): Promise<ClosureBlocker[]> {
  const blockers: ClosureBlocker[] = [];

  const investments = await tx.investment.findMany({
    where: { investorId, status: { notIn: [...INVESTMENT_STATUSES_NOT_BLOCKING_CLOSURE] } },
    select: { id: true, internalRef: true, status: true },
    orderBy: { createdAt: "asc" },
  });
  for (const i of investments) {
    blockers.push({
      kind: "investment_not_closed",
      message: `Investment ${i.internalRef} is still ${i.status === "matured" ? "waiting to be settled" : "open"} (status: ${i.status.replace(/_/g, " ")}). It has to finish, or be cancelled or refunded, before the account can be closed.`,
      investmentId: i.id,
      internalRef: i.internalRef,
      recordId: null,
      status: i.status,
      amount: null,
      owed: null,
      ledgerAccount: null,
    });
  }

  const accounts = await tx.ledgerAccount.findMany({
    where: { ownerType: "investor", ownerId: investorId, accountType: { in: [...OWED_ACCOUNTS] }, NOT: { balance: 0 } },
    select: { accountType: true, balance: true },
    orderBy: { accountType: "asc" },
  });
  for (const a of accounts) {
    const toInvestor = a.balance.gt(0);
    const words = ACCOUNT_WORDS[a.accountType as (typeof OWED_ACCOUNTS)[number]];
    blockers.push({
      kind: "money_owed",
      message: toInvestor
        ? `${BRAND.Company} still holds ${usd(a.balance)} for the investor (${words}). It has to be paid out or refunded first.`
        : `The investor owes ${BRAND.company} ${usd(a.balance)} (${words}). It has to be settled first.`,
      investmentId: null,
      internalRef: null,
      recordId: null,
      status: null,
      amount: a.balance.abs().toFixed(2),
      owed: toInvestor ? "to_investor" : "by_investor",
      ledgerAccount: a.accountType,
    });
  }

  const refunds = await tx.refund.findMany({
    where: { investorId, status: { in: [...OPEN_REFUND_STATUSES] } },
    select: { id: true, status: true, amount: true, investmentId: true, investment: { select: { internalRef: true } } },
    orderBy: { createdAt: "asc" },
  });
  for (const r of refunds) {
    blockers.push({
      kind: "pending_refund",
      message: `A refund of ${usd(r.amount)} has not finished (status: ${r.status.replace(/_/g, " ")}). Wait for it to complete or cancel it first.`,
      investmentId: r.investmentId,
      internalRef: r.investment?.internalRef ?? null,
      recordId: r.id,
      status: r.status,
      amount: r.amount.toFixed(2),
      owed: null,
      ledgerAccount: null,
    });
  }

  const payouts = await tx.payout.findMany({
    where: { investment: { investorId }, status: { in: [...OPEN_PAYOUT_STATUSES] } },
    select: { id: true, status: true, netAmount: true, investmentId: true, investment: { select: { internalRef: true } } },
    orderBy: { createdAt: "asc" },
  });
  for (const p of payouts) {
    blockers.push({
      kind: "pending_payout",
      message: `A payout of ${usd(p.netAmount)} for investment ${p.investment.internalRef} has not been paid (status: ${p.status.replace(/_/g, " ")}). It has to be paid or cancelled first.`,
      investmentId: p.investmentId,
      internalRef: p.investment.internalRef,
      recordId: p.id,
      status: p.status,
      amount: p.netAmount.toFixed(2),
      owed: null,
      ledgerAccount: null,
    });
  }

  const withdrawals = await tx.withdrawal.findMany({
    where: { investorId, status: { in: [...OPEN_WITHDRAWAL_STATUSES] } },
    select: { id: true, status: true, amount: true, investmentId: true, investment: { select: { internalRef: true } } },
    orderBy: { id: "asc" },
  });
  for (const w of withdrawals) {
    blockers.push({
      kind: "pending_withdrawal",
      message: `A withdrawal of ${usd(w.amount)} for investment ${w.investment.internalRef} has not been paid (status: ${w.status.replace(/_/g, " ")}). It has to be paid or rejected first.`,
      investmentId: w.investmentId,
      internalRef: w.investment.internalRef,
      recordId: w.id,
      status: w.status,
      amount: w.amount.toFixed(2),
      owed: null,
      ledgerAccount: null,
    });
  }

  return blockers;
}
