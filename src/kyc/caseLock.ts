import { Prisma } from "../generated/prisma/client";
import { NotFoundError } from "../errors/AppError";
import { cancelPendingRequestsInTx } from "../approvals/service";
import { SYSTEM_ACTOR_ID } from "../config/constants";

/** The approval a High-risk case waits for between its first and second approver (kyc/approval.ts). */
export const HIGH_RISK_APPROVAL = { entityType: "kyc", action: "approve_high_risk" } as const;

/**
 * Every write to a KYC case by compliance, and every change that must re-check it (a re-screen flag), takes this first. Locks, always in this
 * order: the case's pending second-approval request (if any), then the case row. A decision on that request (approvals/service.ts) locks the
 * request first and its execute()/hooks then lock the case, so the two meet in the same order. A new request is only ever raised under the
 * case lock, so no retry is needed. Returns the case as it stands under the lock; 404 when there is none.
 */
export async function lockKycCase(tx: Prisma.TransactionClient, kycId: string) {
  await tx.$queryRaw`
    SELECT id FROM approval_requests
    WHERE entity_type = 'kyc' AND action = ${HIGH_RISK_APPROVAL.action} AND entity_id = ${kycId}::uuid AND status = 'pending'
    FOR UPDATE`;
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM kyc_profiles WHERE id = ${kycId}::uuid FOR UPDATE`;
  if (rows.length === 0) throw new NotFoundError("KYC case");
  return tx.kycProfile.findUniqueOrThrow({ where: { id: kycId }, include: { investor: true } });
}

/**
 * Takes a case waiting for its second approver back to under review: something about it changed (a screening, a risk override, a document,
 * a re-screen flag) or a decision was made on it, so the approval it waits for no longer describes it. Withdraws the pending request as the
 * system (or as the admin whose decision made it moot), in the caller's transaction, under lockKycCase. Does nothing for any other status.
 * Returns whether the case was waiting.
 */
export async function returnToUnderReviewInTx(
  tx: Prisma.TransactionClient,
  kyc: { id: string; status: string },
  reason: string,
  actorId: string = SYSTEM_ACTOR_ID,
): Promise<boolean> {
  if (kyc.status !== "awaiting_second_approval") return false;
  await cancelPendingRequestsInTx(tx, { ...HIGH_RISK_APPROVAL, entityId: kyc.id }, reason, actorId);
  await tx.kycProfile.update({
    where: { id: kyc.id },
    data: { status: "under_review", pendingApprovalRequestId: null, updatedAt: new Date() },
  });
  return true;
}
