import type { Investment, Prisma } from "../generated/prisma/client";
import { transitionInvestment, type InvestmentEventActor } from "../investments/events";
import { notify, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { assertPoolLockHeld } from "./locks";
import { adminPoolActor, evaluatePoolReadiness, SYSTEM_POOL_ACTOR, withdrawPoolApproval, type PoolActor } from "./membership";

/**
 * What happens when the money of a POOLED investment (one whose investor accepted the pooling disclaimer) is in and not short beyond what
 * the company absorbs. It is called from `evaluateFundingAndAdvance` (investments/activation.ts) in place of "move to pending_approval and raise
 * this investment's own activation approval": a pooled investment never has an approval of its own.
 *
 *  - It is parked at `funding_received` ("Funded - waiting for pool" for administrators).
 *  - Not in a pool yet: payments admins are told it is waiting to be put in one.
 *  - In a pool: a pending approval for that pool (its figures just changed) is withdrawn, then the pool is checked for readiness - the last
 *    member's money arriving is what raises the pool's single approval.
 *
 * The caller holds the investment's lock through `lockInvestment`, which also took the pool's lock; asserted here.
 */
export async function settlePooledFunding(
  tx: Prisma.TransactionClient,
  investment: Investment,
  eventActor: InvestmentEventActor,
  investorUserId: string,
): Promise<{ investment: Investment; notificationIds: string[] }> {
  const poolActor: PoolActor = eventActor.kind === "admin" && eventActor.id ? adminPoolActor(eventActor.id) : SYSTEM_POOL_ACTOR;
  const notificationIds: string[] = [];

  if (investment.poolId) {
    await assertPoolLockHeld(tx, investment.poolId);
    // The money behind a pending pool approval just changed: it was raised for figures that no longer hold.
    await withdrawPoolApproval(tx, investment.poolId, poolActor, "A member's payment changed, so the activation request no longer matches the pool.");
  }

  const parked = await transitionInvestment(tx, {
    investmentId: investment.id,
    to: "funding_received",
    type: "funds_received",
    actor: eventActor,
    metadata: { amountReceived: investment.amountReceived?.toFixed(2) ?? null, committedPrincipal: investment.principal.toFixed(2), pooled: true },
  });

  const payload = { investmentId: investment.id };
  notificationIds.push(...(await notify(tx, { type: "investment.funds_received", userId: investorUserId, payload })).notificationIds);

  if (!investment.poolId) {
    notificationIds.push(...(await notifyMany(tx, { type: "payments.pooled_investment_unassigned", userIds: await getPaymentsAdminRecipientUserIds(tx), payload })).notificationIds);
  } else {
    notificationIds.push(...(await evaluatePoolReadiness(tx, investment.poolId, poolActor)));
  }

  return { investment: await tx.investment.findUniqueOrThrow({ where: { id: parked.investment.id } }), notificationIds };
}
