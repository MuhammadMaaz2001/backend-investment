import { Prisma } from "../generated/prisma/client";
import { auditLog } from "../lib/auditLog";
import { SYSTEM_ACTOR_ID } from "../config/constants";
import { transitionInvestment, type InvestmentEventActor } from "../investments/events";
import { OPEN_LINE_STATUSES } from "../payouts/planning";

type Tx = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);

/**
 * A settled investment is closed out (`matured` -> `withdrawn`, event `closed_out`) when everything it owes has been dealt with:
 *   - every dollar of its amount due has been paid out to the investor or reinvested (a withdrawal that is only approved or sent has not
 *     dealt with its share yet - the bank may still send it back), AND
 *   - every payout it earned has been paid: no payout line is still in play and no profit credited to it is waiting for one. The payout
 *     builder only builds for a running or matured investment, so closing it out earlier would leave its final profit unpaid for good.
 * Called, in the same transaction, by whatever might have just completed the last of it (a withdrawal's settlement, a reinvestment's
 * activation, a payout's settlement). Idempotent: closing an investment that is already closed does nothing.
 */
export async function closeOutIfResolved(tx: Tx, investmentId: string, actor: InvestmentEventActor): Promise<boolean> {
  const settlement = await tx.maturitySettlement.findFirst({ where: { investmentId, status: "settled" } });
  if (!settlement || settlement.closedOutAt) return false;

  const paid = (await tx.withdrawal.aggregate({ where: { settlementId: settlement.id, status: "paid" }, _sum: { amount: true } }))._sum.amount ?? ZERO;
  const reinvested = (await tx.maturityRequest.aggregate({ where: { investmentId, status: "completed", planAmount: { not: null } }, _sum: { planAmount: true } }))._sum.planAmount ?? ZERO;
  if (!paid.plus(reinvested).equals(settlement.amountDue)) return false;
  if ((await tx.payout.count({ where: { investmentId, status: { in: [...OPEN_LINE_STATUSES] } } })) > 0) return false;
  if ((await tx.distribution.count({ where: { investmentId, status: { not: "reversed" }, payoutId: null } })) > 0) return false;

  const moved = await transitionInvestment(tx, { investmentId, from: ["matured"], to: "withdrawn", type: "closed_out", actor, metadata: { settlementId: settlement.id } });
  if (!moved.changed) return false;
  const now = new Date();
  await tx.maturitySettlement.update({ where: { id: settlement.id }, data: { closedOutAt: now, updatedAt: now } });
  await auditLog(tx, { actor: actor.id ?? SYSTEM_ACTOR_ID, action: "investment_closed_out", entity: "investment", entityId: investmentId, details: { settlementId: settlement.id } });
  return true;
}

/** A paid withdrawal the bank then sent back: the investment is not closed out after all. */
export async function reopenIfClosedOut(tx: Tx, investmentId: string, actor: InvestmentEventActor): Promise<boolean> {
  const settlement = await tx.maturitySettlement.findFirst({ where: { investmentId, status: "settled", closedOutAt: { not: null } } });
  if (!settlement) return false;
  const moved = await transitionInvestment(tx, { investmentId, from: ["withdrawn"], to: "matured", type: "reopened_after_return", actor, metadata: { settlementId: settlement.id } });
  if (!moved.changed) return false;
  await tx.maturitySettlement.update({ where: { id: settlement.id }, data: { closedOutAt: null, updatedAt: new Date() } });
  await auditLog(tx, { actor: actor.id ?? SYSTEM_ACTOR_ID, action: "investment_reopened_after_return", entity: "investment", entityId: investmentId, details: { settlementId: settlement.id } });
  return true;
}
