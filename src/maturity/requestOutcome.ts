import { Prisma } from "../generated/prisma/client";
import { auditLog } from "../lib/auditLog";
import { SYSTEM_ACTOR_ID } from "../config/constants";
import { LIVE_WITHDRAWAL_STATUSES } from "../withdrawals/availability";

type Tx = Prisma.TransactionClient;
const OPEN_REQUEST_STATUSES = ["requested", "plan_confirmed", "reinvestment_committed"] as const;

/**
 * Where a maturity request stands against what has been raised from it.
 *
 * A withdrawal is raised from the INVESTMENT (an investment has at most one open request), so a live withdrawal on the investment is a withdrawal raised
 * from its open request: from then on the investor can no longer cancel it, and an admin can no longer decline it. A reinvestment is "raised" once an admin
 * confirms its terms (`plan_confirmed`), which already takes it out of the investor's hands.
 *
 * A request is COMPLETED when its outcome is done: a reinvestment when it is activated (maturity/reinvestment.ts), a withdrawal when it is paid
 * (`completeRequestForPaidWithdrawal`, from the withdrawal's settlement). Only a request that is still just `requested` is completed by a withdrawal:
 * one with confirmed reinvestment terms is waiting for its reinvestment, whatever is withdrawn beside it.
 */

/**
 * Whether a withdrawal for this investment is in play (or paid): the request it came from can no longer be cancelled. A withdrawal whose approval was
 * rejected is only marked rejected the next time the withdrawals are read (there is no rejection hook), so it is not counted here either.
 */
export async function hasRaisedWithdrawal(tx: Tx, investmentId: string): Promise<boolean> {
  const live = await tx.withdrawal.findMany({ where: { investmentId, status: { in: [...LIVE_WITHDRAWAL_STATUSES] } }, select: { status: true, approvalRequestId: true } });
  const waiting = live.filter((w) => w.status === "pending_approval" && w.approvalRequestId).map((w) => w.approvalRequestId!);
  const rejected = new Set(waiting.length === 0 ? [] : (await tx.approvalRequest.findMany({ where: { id: { in: waiting }, status: "rejected" }, select: { id: true } })).map((r) => r.id));
  return live.some((w) => !(w.status === "pending_approval" && w.approvalRequestId && rejected.has(w.approvalRequestId)));
}

/** A withdrawal was paid: the investment's request, if it is still only asked for, is done. Returns the request completed, if any. */
export async function completeRequestForPaidWithdrawal(tx: Tx, investmentId: string): Promise<string | null> {
  const request = await tx.maturityRequest.findFirst({ where: { investmentId, status: "requested" }, select: { id: true } });
  if (!request) return null;
  const moved = await tx.maturityRequest.updateMany({ where: { id: request.id, status: "requested" }, data: { status: "completed", updatedAt: new Date() } });
  if (moved.count === 0) return null;
  await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "maturity_request_completed", entity: "maturity_request", entityId: request.id, details: { investmentId, by: "withdrawal_paid" } });
  return request.id;
}

/**
 * The bank sent a paid withdrawal back: a request that payment completed (no reinvestment, nothing set aside) is open again - unless another request has
 * been opened since, which keeps the one-open-request rule.
 */
export async function reopenRequestAfterReturn(tx: Tx, investmentId: string): Promise<string | null> {
  if ((await tx.maturityRequest.count({ where: { investmentId, status: { in: [...OPEN_REQUEST_STATUSES] } } })) > 0) return null;
  const request = await tx.maturityRequest.findFirst({
    where: { investmentId, status: "completed", reinvestmentInvestmentId: null, planAmount: null },
    orderBy: { updatedAt: "desc" },
    select: { id: true },
  });
  if (!request) return null;
  await tx.maturityRequest.update({ where: { id: request.id }, data: { status: "requested", updatedAt: new Date() } });
  await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "maturity_request_reopened", entity: "maturity_request", entityId: request.id, details: { investmentId, by: "withdrawal_returned" } });
  return request.id;
}
