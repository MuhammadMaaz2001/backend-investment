import { Prisma } from "../generated/prisma/client";
import type { prisma } from "../lib/prisma";

type Db = Prisma.TransactionClient | typeof prisma;
const ZERO = new Prisma.Decimal(0);

/** Withdrawals that still hold their share of the principal: everything but the rejected and the cancelled. */
export const LIVE_WITHDRAWAL_STATUSES = ["pending_approval", "approved", "sent", "failed", "held", "paid"] as const;
/** Withdrawals whose transfer has not reached the investor yet (the money sits in the investor's pending-withdrawal account or is about to). */
export const IN_FLIGHT_WITHDRAWAL_STATUSES = ["approved", "sent", "failed", "held"] as const;
/** Requests whose confirmed reinvestment has claimed its part of the principal. */
const RESERVING_REQUEST_STATUSES = ["plan_confirmed", "reinvestment_committed", "completed"] as const;

export interface SettlementBalance {
  due: Prisma.Decimal;
  /** Live withdrawals of this settlement (paid or not). */
  withdrawn: Prisma.Decimal;
  /** The part an administrator has confirmed for a reinvestment (until it is activated, and after). */
  reinvest: Prisma.Decimal;
  /** What can still be withdrawn: due - withdrawn - reinvest. */
  remaining: Prisma.Decimal;
}

/**
 * What is left of a settled investment's amount due: the amount due, less what live withdrawals have claimed, less the part reserved
 * for a confirmed reinvestment. Read fresh wherever it matters, under the investment's row lock, because the per-investor ledger
 * account `withdrawable` cannot say which investment a balance belongs to.
 */
export async function settlementBalance(db: Db, settlement: { id: string; investmentId: string; amountDue: Prisma.Decimal }, exceptWithdrawalId?: string): Promise<SettlementBalance> {
  const withdrawals = await db.withdrawal.aggregate({
    where: { settlementId: settlement.id, status: { in: [...LIVE_WITHDRAWAL_STATUSES] }, ...(exceptWithdrawalId ? { id: { not: exceptWithdrawalId } } : {}) },
    _sum: { amount: true },
  });
  const reserved = await db.maturityRequest.aggregate({
    where: { investmentId: settlement.investmentId, status: { in: [...RESERVING_REQUEST_STATUSES] }, planAmount: { not: null } },
    _sum: { planAmount: true },
  });
  const withdrawn = withdrawals._sum.amount ?? ZERO;
  const reinvest = reserved._sum.planAmount ?? ZERO;
  return { due: settlement.amountDue, withdrawn, reinvest, remaining: settlement.amountDue.minus(withdrawn).minus(reinvest) };
}
