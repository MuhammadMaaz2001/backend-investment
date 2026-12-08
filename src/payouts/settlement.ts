import { Prisma } from "../generated/prisma/client";
import type { PayoutHoldReason } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { ConflictError } from "../errors/AppError";
import { PLATFORM_CURRENCY, SYSTEM_ACTOR_ID } from "../config/constants";
import { postTransaction, type PostingInput } from "../ledger/service";
import { BANK_FEE_TRANSACTION_TYPE, bankFeePostings } from "../ledger/bankFee";
import { splitAmountByWeight } from "../ledger/rounding";
import { notify, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { attemptOf, registerOutboundSettlement, type OutboundDestination } from "../payments/outbound";
import { notifyInvestorOfReturnedTransfer } from "../payments/returnNotice";
import { destinationMatches, type DestinationFingerprint } from "../payments/destinationCheck";
import { destinationFromInvestorAccount, toBeneficiary } from "../refunds/destination";
import type { AirwallexTransfer } from "../lib/airwallex";
import { evaluateLineHold, holdReasonText, INVESTOR_NOTIFIED_HOLD_REASONS } from "./holds";
import { isPayoutSendingPaused } from "./settings";
import { enqueueMaturityStatement, enqueuePayoutAdvice } from "../jobs/statements";
import { closeOutIfResolved, reopenIfClosedOut } from "../maturity/closeOut";
import { SYSTEM_EVENT_ACTOR } from "../investments/events";
import { BRAND } from "../config/brand";

/**
 * What happens to a payout line as its transfer moves (called by payments/outbound.ts). The ledger is written at
 * SETTLEMENT, not at acceptance:
 *   accepted   the line is `sent`; only the bank fee is posted (the company's own cost), the investor is told it was sent
 *   settled    `paid`: DR investor profit_payable / CR the categories the money came out of (net amount, split by the
 *              investment's snapshot weights), exactly once
 *   failed     before acceptance, or accepted-then-failed: `failed`, nothing was posted for the principal, an admin is
 *              told and retries it (never automatically)
 *   returned   the bank sent a settled payout back: the paid posting is mirrored, the line goes back to `held`
 *              (returned_by_bank) until an admin releases it, the investor and the payments admins are told
 * Every guarded transition is on the line's own status, so a repeated webhook finds nothing to do. Ledger keys are
 * per PAYMENT (a line that was returned and sent again has a second payment), never per line: the ledger silently
 * returns the first posting for a repeated key.
 */

type Tx = Prisma.TransactionClient;
const usd = (d: Prisma.Decimal) => `${PLATFORM_CURRENCY} ${d.toFixed(2)}`;
const todayUtc = () => new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");

async function investorUserIdOf(tx: Tx, investmentId: string): Promise<{ userId: string; internalRef: string; investorId: string }> {
  const inv = await tx.investment.findUniqueOrThrow({ where: { id: investmentId }, select: { internalRef: true, investorId: true, investor: { select: { userId: true } } } });
  return { userId: inv.investor.userId, internalRef: inv.internalRef, investorId: inv.investorId };
}

async function notifyPaymentsAdmins(tx: Tx, type: "payments.payout_failed" | "payments.payout_returned"): Promise<string[]> {
  const recipients = await getPaymentsAdminRecipientUserIds(tx);
  return (await notifyMany(tx, { type, userIds: recipients })).notificationIds;
}

/** The ledger legs that pay a line: the categories (by id, as accrual orders them) are credited what leaves the pool, then the investor's payable is cleared. */
async function paidPostings(tx: Tx, payout: { investmentId: string; netAmount: Prisma.Decimal }, investorId: string): Promise<PostingInput[]> {
  const allocations = await tx.investmentAllocation.findMany({ where: { investmentId: payout.investmentId }, orderBy: { categoryId: "asc" } });
  if (allocations.length === 0) throw new Error("This investment has no category allocation snapshot, so the pool movement of its payout cannot be split.");
  const shares = splitAmountByWeight(payout.netAmount, allocations.map((a) => ({ key: a.categoryId, weight: a.weight })));
  const postings: PostingInput[] = [];
  for (const share of shares) {
    if (share.amount.isZero()) continue;
    postings.push({ ownerType: "category", ownerId: share.key, accountType: "category_allocation", direction: "credit", amount: share.amount });
  }
  postings.push({ ownerType: "investor", ownerId: investorId, accountType: "profit_payable", direction: "debit", amount: payout.netAmount });
  return postings;
}

registerOutboundSettlement("payout", {
  sendingPaused: isPayoutSendingPaused,

  /**
   * The check just before the transfer is created, from the records as they are now. Holds (and sends nothing) if the
   * line is no longer approved, the investor or investment no longer qualifies, the account is not valid, or the
   * account's details are not those the approver was shown. Otherwise writes the destination onto the payment (once)
   * and returns it.
   */
  async beforeSend(payment) {
    const line = await prisma.payout.findUnique({ where: { id: payment.settlesId! }, include: { batch: { select: { status: true } }, investment: { select: { internalRef: true } }, distributions: { select: { capAmount: true } } } });
    const hold = (reason: string, code?: PayoutHoldReason) => ({ action: "hold" as const, reason, code });
    if (!line || line.status !== "approved" || line.batch?.status !== "approved") return hold("This payout is no longer approved to be sent, so it was not sent.");

    const cap = line.distributions.reduce((t, d) => t.plus(d.capAmount), new Prisma.Decimal(0));
    const verdict = await evaluateLineHold(prisma, { investmentId: line.investmentId, grossAmount: line.grossAmount, capTotal: cap }, { rail: "airwallex" });
    if (verdict.reason) return hold(`Not sent: ${holdReasonText(verdict.reason)}`, verdict.reason);

    const account = verdict.account!;
    const live = verdict.destination!;
    const seen = line.approvedDestination as DestinationFingerprint | null;
    const stored = payment.destination as unknown as OutboundDestination | null;
    if (!seen || !destinationMatches(seen.hash, account) || seen.detailsChangedAt !== live.detailsChangedAt || (stored?.destinationHash && !destinationMatches(stored.destinationHash, account))) {
      return hold(`Not sent: ${holdReasonText("bank_details_changed")}`, "bank_details_changed");
    }

    const destination: OutboundDestination = {
      beneficiary: toBeneficiary(destinationFromInvestorAccount(account, null)),
      reference: `${BRAND.name} payout ${line.investment.internalRef}`,
      destinationHash: live.hash,
    };
    if (!stored) {
      // Written once; a later attempt compares the live account with this (above) and never re-decides it.
      await prisma.paymentTransaction.updateMany({ where: { id: payment.id, destination: { equals: Prisma.DbNull } }, data: { destination: destination as unknown as Prisma.InputJsonValue } });
    }
    return { action: "send" as const, destination: stored && destinationMatches(stored.destinationHash, account) ? stored : destination };
  },

  /** Paid by hand: the sender's checks again, inside the recording's transaction (payments/manualSettle.ts). */
  async checkManual(tx, payment) {
    const line = await tx.payout.findUnique({ where: { id: payment.settlesId! }, include: { batch: { select: { status: true } }, distributions: { select: { capAmount: true } } } });
    if (!line || !(["approved", "failed"] as string[]).includes(line.status) || line.batch?.status !== "approved") return { ok: false as const, reason: "This payout is no longer approved to be paid." };
    const cap = line.distributions.reduce((t, d) => t.plus(d.capAmount), new Prisma.Decimal(0));
    const verdict = await evaluateLineHold(tx, { investmentId: line.investmentId, grossAmount: line.grossAmount, capTotal: cap }, { rail: "manual" });
    if (verdict.reason) return { ok: false as const, reason: holdReasonText(verdict.reason) };
    const seen = line.approvedDestination as DestinationFingerprint | null;
    if (!seen || !destinationMatches(seen.hash, verdict.account!) || seen.detailsChangedAt !== verdict.destination!.detailsChangedAt) return { ok: false as const, reason: holdReasonText("bank_details_changed") };
    return { ok: true as const };
  },

  async onHeldBeforeSend(tx, payment, _reason, code) {
    const line = await tx.payout.findUnique({ where: { id: payment.settlesId! } });
    if (!line || line.status !== "approved") return [];
    const reason = (code as PayoutHoldReason | undefined) ?? "investment_not_payable";
    const now = new Date();
    await tx.payout.update({ where: { id: line.id }, data: { status: "held", heldReason: reason, heldNote: null, heldBy: null, heldAt: now, updatedAt: now } });
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "payout_line_held", entity: "payout", entityId: line.id, details: { heldReason: reason, at: "send", paymentTransactionId: payment.id } });
    if (!INVESTOR_NOTIFIED_HOLD_REASONS.includes(reason)) return [];
    const who = await investorUserIdOf(tx, line.investmentId);
    return (await notify(tx, { type: "investor.payout_held", userId: who.userId, payload: { investmentId: line.investmentId } })).notificationIds;
  },

  async onAccepted(tx, payment, transfer: AirwallexTransfer, ctx) {
    const line = await tx.payout.findUniqueOrThrow({ where: { id: payment.settlesId! } });
    const moved = await tx.payout.updateMany({ where: { id: line.id, status: { in: ["approved", "failed"] } }, data: { status: "sent", updatedAt: new Date() } });
    if (moved.count === 0) throw new ConflictError("This payout is no longer waiting to be sent, so its transfer could not be recorded.");

    const who = await investorUserIdOf(tx, line.investmentId);
    const fee = transfer.feeAmount;
    if (fee && fee.gt(0) && (transfer.feeCurrency ?? PLATFORM_CURRENCY) === PLATFORM_CURRENCY) {
      await postTransaction(tx, {
        idempotencyKey: `${BANK_FEE_TRANSACTION_TYPE}:payout:${payment.id}:${attemptOf(payment.requestId)}`,
        type: BANK_FEE_TRANSACTION_TYPE,
        sourceType: "payout",
        sourceId: line.id,
        reference: who.internalRef,
        remarks: `Bank fee of ${usd(fee)} charged by ${ctx?.via === "manual" ? "the bank" : "Airwallex"} for sending a payout. ${BRAND.Company} pays it; the investor still receives the full ${usd(line.netAmount)}.`,
        postings: bankFeePostings(fee),
      });
    }
    // Paid by hand, the investor hears once, when it is recorded as paid (onCompleted), not twice in the same second.
    if (ctx?.via === "manual") return [];
    return (await notify(tx, { type: "investor.payout_sent", userId: who.userId, payload: { investmentId: line.investmentId } })).notificationIds;
  },

  async onCompleted(tx, payment, ctx) {
    const line = await tx.payout.findUniqueOrThrow({ where: { id: payment.settlesId! } });
    if (line.status !== "sent") return []; // already settled by an earlier delivery (or not in a state to be)
    if (!line.taxWithheld.isZero()) throw new Error("A payout with tax withheld cannot be paid yet: its tax is not posted anywhere.");
    const who = await investorUserIdOf(tx, line.investmentId);
    const posted = await postTransaction(tx, {
      idempotencyKey: `payout_paid:${payment.id}`,
      type: "payout_paid",
      ...ctx?.ledgerActors,
      sourceType: "payout",
      sourceId: line.id,
      reference: who.internalRef,
      remarks: `Payout of ${usd(line.netAmount)} for investment ${who.internalRef} delivered by the bank: what was owed to the investor is cleared and the money has left the pool it was held in.`,
      postings: await paidPostings(tx, line, who.investorId),
    });
    await tx.payout.update({ where: { id: line.id }, data: { status: "paid", paidDate: ctx?.paidOn ?? todayUtc(), ledgerTransactionId: posted.transaction.id, updatedAt: new Date() } });
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "payout_paid", entity: "payout", entityId: line.id, details: { net: line.netAmount.toFixed(2), paymentTransactionId: payment.id } });
    // The last payout of an investment whose principal has already been dealt with closes it out.
    await closeOutIfResolved(tx, line.investmentId, SYSTEM_EVENT_ACTOR);
    // The investor hears the money reached their bank (in the app; no amount).
    return (await notify(tx, { type: "investor.payout_paid", userId: who.userId, payload: { investmentId: line.investmentId } })).notificationIds;
  },

  /** After the settlement has committed: the payout advice is written by a background job (jobs/statements.ts), never in the settlement's own transaction. */
  async afterCompleted(payment) {
    await enqueuePayoutAdvice(payment.settlesId!);
    // The last payout of an investment that was already paid out in full completes its maturity statement.
    const line = await prisma.payout.findUnique({ where: { id: payment.settlesId! }, select: { investmentId: true } });
    if (line) await enqueueMaturityStatement(line.investmentId);
  },

  /** Refused by Airwallex (or could not be confirmed after the allowed attempts) before it was accepted. Nothing was posted. */
  async onFailed(tx, payment, reason) {
    const moved = await tx.payout.updateMany({ where: { id: payment.settlesId!, status: "approved" }, data: { status: "failed", updatedAt: new Date() } });
    if (moved.count === 0) return [];
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "payout_failed", entity: "payout", entityId: payment.settlesId!, details: { reason, paymentTransactionId: payment.id } });
    return notifyPaymentsAdmins(tx, "payments.payout_failed");
  },

  /** Accepted, then failed or cancelled before settling. The principal was never posted, so nothing is undone; the fee stays. */
  async onReturned(tx, payment, reason) {
    const moved = await tx.payout.updateMany({ where: { id: payment.settlesId!, status: "sent" }, data: { status: "failed", updatedAt: new Date() } });
    if (moved.count === 0) return [];
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "payout_failed", entity: "payout", entityId: payment.settlesId!, details: { reason, paymentTransactionId: payment.id, afterAcceptance: true } });
    return notifyPaymentsAdmins(tx, "payments.payout_failed");
  },

  /** The bank reported the payout delivered, then took it back. Everything the settlement wrote is mirrored, once. */
  async onReturnedAfterCompletion(tx, payment) {
    const line = await tx.payout.findUniqueOrThrow({ where: { id: payment.settlesId! } });
    const moved = await tx.payout.updateMany({
      where: { id: line.id, status: "paid" },
      data: { status: "held", heldReason: "returned_by_bank", heldNote: null, heldBy: null, heldAt: new Date(), returnedAt: new Date(), paidDate: null, updatedAt: new Date() },
    });
    if (moved.count === 0) return [];

    const who = await investorUserIdOf(tx, line.investmentId);
    const original = line.ledgerTransactionId ? await tx.ledgerPosting.findMany({ where: { transactionId: line.ledgerTransactionId }, include: { account: true }, orderBy: { createdAt: "asc" } }) : [];
    if (original.length === 0) throw new Error(`Payout ${line.id} was paid without a ledger entry, so its return cannot be mirrored.`);
    await postTransaction(tx, {
      idempotencyKey: `payout_returned:${payment.id}`,
      type: "payout_returned",
      sourceType: "payout",
      sourceId: line.id,
      reference: who.internalRef,
      remarks: `The bank returned the payout of ${usd(line.netAmount)} for investment ${who.internalRef} after reporting it delivered, so the money is back with ${BRAND.company} and the earlier entry is reversed. The bank fee already charged is not reversed.`,
      postings: original.map((p) => ({ ownerType: p.account.ownerType, ownerId: p.account.ownerId, accountType: p.account.accountType, direction: p.direction === "debit" ? ("credit" as const) : ("debit" as const), amount: p.amount })),
    });
    await tx.payout.update({ where: { id: line.id }, data: { ledgerTransactionId: null } });
    // A closed-out investment whose payout the bank took back is not finished after all: its payout is held and owed again.
    await reopenIfClosedOut(tx, line.investmentId, SYSTEM_EVENT_ACTOR);
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "payout_returned", entity: "payout", entityId: line.id, details: { paymentTransactionId: payment.id, net: line.netAmount.toFixed(2) } });
    const adminNotices = await notifyPaymentsAdmins(tx, "payments.payout_returned");
    return [...adminNotices, ...(await notifyInvestorOfReturnedTransfer(tx, { settlesType: "payout", investorUserId: who.userId, investmentId: line.investmentId }))];
  },
});

