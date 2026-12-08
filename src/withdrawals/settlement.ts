import { Prisma } from "../generated/prisma/client";
import type { WithdrawalHoldReason } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { ConflictError } from "../errors/AppError";
import { PLATFORM_CURRENCY, SYSTEM_ACTOR_ID } from "../config/constants";
import { postTransaction, type PostingInput } from "../ledger/service";
import { BANK_FEE_TRANSACTION_TYPE, bankFeePostings } from "../ledger/bankFee";
import { notify, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { attemptOf, registerOutboundSettlement, type OutboundDestination } from "../payments/outbound";
import { notifyInvestorOfReturnedTransfer } from "../payments/returnNotice";
import { destinationMatches } from "../payments/destinationCheck";
import { destinationFromInvestorAccount, toBeneficiary } from "../refunds/destination";
import type { AirwallexTransfer } from "../lib/airwallex";
import { isPayoutSendingPaused } from "../payouts/settings";
import { enqueueMaturityStatement, enqueueWithdrawalConfirmation } from "../jobs/statements";
import { SYSTEM_EVENT_ACTOR } from "../investments/events";
import { closeOutIfResolved, reopenIfClosedOut } from "../maturity/closeOut";
import { completeRequestForPaidWithdrawal, reopenRequestAfterReturn } from "../maturity/requestOutcome";
import { poolShares } from "../maturity/settlement";
import { INVESTOR_NOTIFIED_WITHDRAWAL_HOLDS, evaluateWithdrawalHold, withdrawalHoldText, type StoredDestination } from "./holds";
import { BRAND } from "../config/brand";

/**
 * What happens to a withdrawal as its transfer moves (called by payments/outbound.ts). The principal was set aside when it was approved
 * (DR withdrawable / CR pending_withdrawal); here the rest of the ledger follows the money:
 *   before sending  where the money goes is decided NOW from the records as they are (the investor's current, validated account); a
 *                   changed or invalid account holds the withdrawal and nothing is sent
 *   accepted        `sent`; only the bank fee is posted (the company's own cost); the investor is told it is on its way
 *   settled         `paid`: DR investor pending_withdrawal / CR the categories the money came out of (split by the investment's weights),
 *                   exactly once; the investment is closed out if that was the last of its amount due
 *   failed          before acceptance, or accepted then failed: `failed`, an admin retries or cancels it (never automatic)
 *   returned        the bank sent a settled one back: the paid posting is mirrored, it goes back to `held` (returned_by_bank), the investment
 *                   is reopened if it had closed out, the investor and the payments admins are told
 * The same kill switch as payouts (the super admin's, off in production) decides whether anything is sent at all. Every guarded transition
 * is on the withdrawal's own status, so a repeated webhook finds nothing to do; ledger keys are per PAYMENT, never per withdrawal.
 */

type Tx = Prisma.TransactionClient;
const usd = (d: Prisma.Decimal) => `${PLATFORM_CURRENCY} ${d.toFixed(2)}`;
const todayUtc = () => new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");

async function investorOf(tx: Tx, investmentId: string) {
  const inv = await tx.investment.findUniqueOrThrow({ where: { id: investmentId }, select: { internalRef: true, investorId: true, investor: { select: { userId: true } } } });
  return { userId: inv.investor.userId, internalRef: inv.internalRef, investorId: inv.investorId };
}

async function notifyPaymentsAdmins(tx: Tx, type: "payments.withdrawal_failed" | "payments.withdrawal_returned", withdrawalId: string): Promise<string[]> {
  const recipients = await getPaymentsAdminRecipientUserIds(tx);
  return (await notifyMany(tx, { type, userIds: recipients, payload: { withdrawalId } })).notificationIds;
}

/** The legs that pay it: the categories are credited what leaves the pool, then the investor's set-aside money is cleared. */
async function paidPostings(tx: Tx, w: { investmentId: string; amount: Prisma.Decimal }, investorId: string): Promise<PostingInput[]> {
  const postings: PostingInput[] = [];
  for (const share of await poolShares(tx, w.investmentId, w.amount)) {
    if (!share.amount.isZero()) postings.push({ ownerType: "category", ownerId: share.key, accountType: "category_allocation", direction: "credit", amount: share.amount });
  }
  postings.push({ ownerType: "investor", ownerId: investorId, accountType: "pending_withdrawal", direction: "debit", amount: w.amount });
  return postings;
}

registerOutboundSettlement("withdrawal", {
  sendingPaused: isPayoutSendingPaused,

  async beforeSend(payment) {
    const w = await prisma.withdrawal.findUnique({ where: { id: payment.settlesId! }, include: { investment: { select: { internalRef: true, status: true } } } });
    const hold = (reason: string, code?: WithdrawalHoldReason) => ({ action: "hold" as const, reason, code });
    if (!w || w.status !== "approved" || w.paymentTransactionId !== payment.id) return hold("This withdrawal is no longer approved to be sent, so it was not sent.");
    if (w.investment.status !== "matured") return hold("The investment is no longer waiting to be paid out, so this withdrawal was not sent.", "admin_hold");

    const verdict = await evaluateWithdrawalHold(prisma, { investmentId: w.investmentId, approved: w.approvedDestination as unknown as StoredDestination | null }, { rail: "airwallex" });
    if (verdict.reason) return hold(`Not sent: ${withdrawalHoldText(verdict.reason)}`, verdict.reason);
    const account = verdict.account!;
    const stored = payment.destination as unknown as OutboundDestination | null;
    if (stored?.destinationHash && !destinationMatches(stored.destinationHash, account)) return hold(`Not sent: ${withdrawalHoldText("bank_details_changed")}`, "bank_details_changed");

    const destination: OutboundDestination = {
      beneficiary: toBeneficiary(destinationFromInvestorAccount(account, null)),
      reference: `${BRAND.name} withdrawal ${w.investment.internalRef}`,
      destinationHash: verdict.live!.hash,
    };
    if (!stored) {
      // Written once; a later attempt compares the live account with this (above) and never re-decides it.
      await prisma.paymentTransaction.updateMany({ where: { id: payment.id, destination: { equals: Prisma.DbNull } }, data: { destination: destination as unknown as Prisma.InputJsonValue } });
    }
    return { action: "send" as const, destination: stored && destinationMatches(stored.destinationHash, account) ? stored : destination };
  },

  /** Paid by hand: the sender's checks again, inside the recording's transaction (payments/manualSettle.ts). */
  async checkManual(tx, payment) {
    const w = await tx.withdrawal.findUnique({ where: { id: payment.settlesId! }, include: { investment: { select: { status: true } } } });
    if (!w || !(["approved", "failed"] as string[]).includes(w.status) || w.paymentTransactionId !== payment.id) return { ok: false as const, reason: "This withdrawal is no longer approved to be paid." };
    if (w.investment.status !== "matured") return { ok: false as const, reason: "The investment is no longer waiting to be paid out." };
    const verdict = await evaluateWithdrawalHold(tx, { investmentId: w.investmentId, approved: w.approvedDestination as unknown as StoredDestination | null }, { rail: "manual" });
    if (verdict.reason) return { ok: false as const, reason: withdrawalHoldText(verdict.reason) };
    return { ok: true as const };
  },

  async onHeldBeforeSend(tx, payment, _reason, code) {
    const w = await tx.withdrawal.findUnique({ where: { id: payment.settlesId! } });
    if (!w || w.status !== "approved") return [];
    const reason = (code as WithdrawalHoldReason | undefined) ?? "admin_hold";
    const now = new Date();
    await tx.withdrawal.update({ where: { id: w.id }, data: { status: "held", heldReason: reason, heldNote: null, heldBy: null, heldAt: now, updatedAt: now } });
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "withdrawal_held", entity: "withdrawal", entityId: w.id, details: { heldReason: reason, at: "send", paymentTransactionId: payment.id } });
    if (!INVESTOR_NOTIFIED_WITHDRAWAL_HOLDS.includes(reason)) return [];
    const who = await investorOf(tx, w.investmentId);
    return (await notify(tx, { type: "investor.withdrawal_held", userId: who.userId, payload: { investmentId: w.investmentId } })).notificationIds;
  },

  async onAccepted(tx, payment, transfer: AirwallexTransfer, ctx) {
    const w = await tx.withdrawal.findUniqueOrThrow({ where: { id: payment.settlesId! } });
    const moved = await tx.withdrawal.updateMany({ where: { id: w.id, status: { in: ["approved", "failed"] } }, data: { status: "sent", updatedAt: new Date() } });
    if (moved.count === 0) throw new ConflictError("This withdrawal is no longer waiting to be sent, so its transfer could not be recorded.");

    const who = await investorOf(tx, w.investmentId);
    const fee = transfer.feeAmount;
    if (fee && fee.gt(0) && (transfer.feeCurrency ?? PLATFORM_CURRENCY) === PLATFORM_CURRENCY) {
      await postTransaction(tx, {
        idempotencyKey: `${BANK_FEE_TRANSACTION_TYPE}:withdrawal:${payment.id}:${attemptOf(payment.requestId)}`,
        type: BANK_FEE_TRANSACTION_TYPE,
        sourceType: "withdrawal",
        sourceId: w.id,
        reference: who.internalRef,
        remarks: `Bank fee of ${usd(fee)} charged by ${ctx?.via === "manual" ? "the bank" : "Airwallex"} for sending a withdrawal. ${BRAND.Company} pays it; the investor still receives the full ${usd(w.amount)}.`,
        postings: bankFeePostings(fee),
      });
    }
    // Paid by hand, the investor hears once, when it is recorded as paid (onCompleted).
    if (ctx?.via === "manual") return [];
    return (await notify(tx, { type: "investor.withdrawal_sent", userId: who.userId, payload: { investmentId: w.investmentId } })).notificationIds;
  },

  async onCompleted(tx, payment, ctx) {
    const w = await tx.withdrawal.findUniqueOrThrow({ where: { id: payment.settlesId! } });
    if (w.status !== "sent") return []; // already settled by an earlier delivery (or not in a state to be)
    const who = await investorOf(tx, w.investmentId);
    const posted = await postTransaction(tx, {
      idempotencyKey: `withdrawal_paid:${payment.id}`,
      type: "withdrawal_paid",
      ...ctx?.ledgerActors,
      sourceType: "withdrawal",
      sourceId: w.id,
      reference: who.internalRef,
      remarks: `Withdrawal of ${usd(w.amount)} of principal on investment ${who.internalRef} delivered by the bank: the money set aside for the investor is cleared and has left the pool it was held in.`,
      postings: await paidPostings(tx, w, who.investorId),
    });
    await tx.withdrawal.update({ where: { id: w.id }, data: { status: "paid", paidDate: ctx?.paidOn ?? todayUtc(), ledgerTransactionId: posted.transaction.id, updatedAt: new Date() } });
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "withdrawal_paid", entity: "withdrawal", entityId: w.id, details: { amount: w.amount.toFixed(2), paymentTransactionId: payment.id } });
    await completeRequestForPaidWithdrawal(tx, w.investmentId);
    await closeOutIfResolved(tx, w.investmentId, SYSTEM_EVENT_ACTOR);
    return (await notify(tx, { type: "investor.withdrawal_paid", userId: who.userId, payload: { investmentId: w.investmentId } })).notificationIds;
  },

  /** After the settlement has committed: the withdrawal confirmation of this payment, and the maturity statement if that was the last of the
   * investment (both written by a background job, never in the settlement's own transaction). */
  async afterCompleted(payment) {
    await enqueueWithdrawalConfirmation(payment.id);
    const w = await prisma.withdrawal.findUnique({ where: { id: payment.settlesId! }, select: { investmentId: true } });
    if (w) await enqueueMaturityStatement(w.investmentId);
  },

  /** Refused by Airwallex (or could not be confirmed after the allowed attempts) before it was accepted. Nothing was posted beyond the money set aside. */
  async onFailed(tx, payment, reason) {
    const moved = await tx.withdrawal.updateMany({ where: { id: payment.settlesId!, status: "approved" }, data: { status: "failed", updatedAt: new Date() } });
    if (moved.count === 0) return [];
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "withdrawal_failed", entity: "withdrawal", entityId: payment.settlesId!, details: { reason, paymentTransactionId: payment.id } });
    return notifyPaymentsAdmins(tx, "payments.withdrawal_failed", payment.settlesId!);
  },

  /** Accepted, then failed or cancelled before settling. The money was never posted out of the pool, so nothing is undone; the fee stays. */
  async onReturned(tx, payment, reason) {
    const moved = await tx.withdrawal.updateMany({ where: { id: payment.settlesId!, status: "sent" }, data: { status: "failed", updatedAt: new Date() } });
    if (moved.count === 0) return [];
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "withdrawal_failed", entity: "withdrawal", entityId: payment.settlesId!, details: { reason, paymentTransactionId: payment.id, afterAcceptance: true } });
    return notifyPaymentsAdmins(tx, "payments.withdrawal_failed", payment.settlesId!);
  },

  /** The bank reported the withdrawal delivered, then took it back. Everything the settlement wrote is mirrored, once. */
  async onReturnedAfterCompletion(tx, payment) {
    const w = await tx.withdrawal.findUniqueOrThrow({ where: { id: payment.settlesId! } });
    const moved = await tx.withdrawal.updateMany({
      where: { id: w.id, status: "paid" },
      data: { status: "held", heldReason: "returned_by_bank", heldNote: null, heldBy: null, heldAt: new Date(), returnedAt: new Date(), paidDate: null, updatedAt: new Date() },
    });
    if (moved.count === 0) return [];

    const who = await investorOf(tx, w.investmentId);
    const original = w.ledgerTransactionId ? await tx.ledgerPosting.findMany({ where: { transactionId: w.ledgerTransactionId }, include: { account: true }, orderBy: { createdAt: "asc" } }) : [];
    if (original.length === 0) throw new Error(`Withdrawal ${w.id} was paid without a ledger entry, so its return cannot be mirrored.`);
    await postTransaction(tx, {
      idempotencyKey: `withdrawal_returned:${payment.id}`,
      type: "withdrawal_returned",
      sourceType: "withdrawal",
      sourceId: w.id,
      reference: who.internalRef,
      remarks: `The bank returned the withdrawal of ${usd(w.amount)} for investment ${who.internalRef} after reporting it delivered, so the money is back with ${BRAND.company} and the earlier entry is reversed. The bank fee already charged is not reversed.`,
      postings: original.map((p) => ({ ownerType: p.account.ownerType, ownerId: p.account.ownerId, accountType: p.account.accountType, direction: p.direction === "debit" ? ("credit" as const) : ("debit" as const), amount: p.amount })),
    });
    await tx.withdrawal.update({ where: { id: w.id }, data: { ledgerTransactionId: null } });
    await reopenIfClosedOut(tx, w.investmentId, SYSTEM_EVENT_ACTOR);
    await reopenRequestAfterReturn(tx, w.investmentId);
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "withdrawal_returned", entity: "withdrawal", entityId: w.id, details: { paymentTransactionId: payment.id, amount: w.amount.toFixed(2) } });
    const adminNotices = await notifyPaymentsAdmins(tx, "payments.withdrawal_returned", w.id);
    return [...adminNotices, ...(await notifyInvestorOfReturnedTransfer(tx, { settlesType: "withdrawal", investorUserId: who.userId, investmentId: w.investmentId }))];
  },
});
