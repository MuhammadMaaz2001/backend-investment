import type { Prisma, SettlesType } from "../generated/prisma/client";
import { notify } from "../notifications/service";
import type { NotificationEventType } from "../notifications/events";

/**
 * Tells an investor that the bank returned money the company had sent them, after reporting it delivered.
 * Called from an outbound settlement's `onReturnedAfterCompletion` (payments/outbound.ts), inside the
 * transaction that records the return - so it is written once, with the guarded transition that makes
 * the return happen once, and never for a transfer that completed and stayed completed.
 *
 * What is said depends on what was being sent, so the email is chosen by the payment's `settlesType`.
 * A later payout settlement adds its own entry here and calls this from its own hook; it needs no other
 * change. Every notice says the same three things and nothing more: it came back, nothing reached their
 * account, check the bank details. No amount and no account detail, ever (email is not a safe channel).
 */
const RETURN_NOTICE: Partial<Record<SettlesType, NotificationEventType>> = {
  refund: "investment.refund_returned",
  payout: "investor.payout_returned",
  withdrawal: "investor.withdrawal_returned",
};

/** The notification ids to dispatch after the transaction commits ([] when this kind of payment has no notice). */
export async function notifyInvestorOfReturnedTransfer(tx: Prisma.TransactionClient, input: { settlesType: SettlesType; investorUserId: string; investmentId?: string | null }): Promise<string[]> {
  const type = RETURN_NOTICE[input.settlesType];
  if (!type) return [];
  return (await notify(tx, { type, userId: input.investorUserId, payload: input.investmentId ? { investmentId: input.investmentId } : undefined })).notificationIds;
}
