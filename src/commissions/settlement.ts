import { Prisma } from "../generated/prisma/client";
import type { CommissionHoldReason } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { ConflictError } from "../errors/AppError";
import { PLATFORM_CURRENCY, PLATFORM_LEDGER_OWNER_ID, SYSTEM_ACTOR_ID } from "../config/constants";
import { postTransaction, type PostingInput } from "../ledger/service";
import type { LedgerActors } from "../ledger/approvalActors";
import { BANK_FEE_TRANSACTION_TYPE, bankFeePostings } from "../ledger/bankFee";
import { splitAmountByWeight } from "../ledger/rounding";
import { notify, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { attemptOf, registerOutboundSettlement, type OutboundDestination } from "../payments/outbound";
import { destinationMatches, type DestinationFingerprint } from "../payments/destinationCheck";
import { destinationFromInvestorAccount, toBeneficiary } from "../refunds/destination";
import type { AirwallexTransfer } from "../lib/airwallex";
import { SYSTEM_EVENT_ACTOR, type InvestmentEventActor } from "../investments/events";
import { isPayoutSendingPaused } from "../payouts/settings";
import { todayUtc } from "./dates";
import { reconcileClawbackInTx } from "./clawback";
import { AGENT_NOTIFIED_HOLD_REASONS, COMMISSION_DESTINATION_PURPOSE, evaluatePaymentHold, holdReasonText } from "./holds";
import { recordOffsetsInTx } from "./debts";
import { recordCommissionEvent } from "./events";
import { lockPayment, recordedOffsets, setCommissionStatuses } from "./paymentState";
import { BRAND } from "../config/brand";

/**
 * What happens to a commission payment as its transfer moves (called by payments/outbound.ts). The ledger is written at SETTLEMENT, not at
 * acceptance or approval:
 *   accepted   `sent`; only the bank fee is posted (the company's own cost), the agent is told it is on its way
 *   settled    `paid`: DR agent commission_payable for what was due / CR the categories the cash came out of (split by the commissions' investments'
 *              snapshot weights) / CR bricketx_share for the part withheld to recover what the agent owed back, exactly once
 *   failed     before acceptance, or accepted-then-failed: `failed`, nothing posted, an admin retries it (never automatically)
 *   returned   the bank sent a settled payment back: the cash part is mirrored, the payment goes to `held` (returned_by_bank) until an admin
 *              releases it, its commissions are unpaid again; what was recovered from the agent's debts stays recovered
 * A payment that is all offset has no transfer and settles at approval (`settled_by_offset`). Ledger keys are per outbound transfer, never per
 * payment: the ledger silently returns the first posting for a repeated key.
 */

type Tx = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);
const usd = (d: Prisma.Decimal) => `${PLATFORM_CURRENCY} ${d.toFixed(2)}`;

async function notifyPaymentsAdmins(tx: Tx, type: "commissions.payment_failed" | "commissions.payment_returned"): Promise<string[]> {
  return (await notifyMany(tx, { type, userIds: await getPaymentsAdminRecipientUserIds(tx) })).notificationIds;
}

/** The cash side of a payment: each commission's amount split by its investment's snapshot weights, summed by category, and the cash split in that mix. */
async function cashLegs(tx: Tx, paymentId: string, cash: Prisma.Decimal): Promise<PostingInput[]> {
  const commissions = await tx.commission.findMany({ where: { paymentId, status: { not: "clawed_back" } }, select: { amount: true, investmentId: true }, orderBy: { id: "asc" } });
  const byCategory = new Map<string, Prisma.Decimal>();
  for (const c of commissions) {
    const allocations = await tx.investmentAllocation.findMany({ where: { investmentId: c.investmentId }, orderBy: { categoryId: "asc" } });
    if (allocations.length === 0) throw new Error("An investment behind a commission has no category allocation snapshot, so the pool movement of its payment cannot be split.");
    for (const share of splitAmountByWeight(c.amount, allocations.map((a) => ({ key: a.categoryId, weight: a.weight })))) {
      byCategory.set(share.key, (byCategory.get(share.key) ?? ZERO).plus(share.amount));
    }
  }
  const mix = [...byCategory.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  const mixTotal = mix.reduce((t, [, v]) => t.plus(v), ZERO);
  if (mixTotal.isZero()) throw new Error("A commission payment has no commissions to split.");
  const split = splitAmountByWeight(cash, mix.map(([key, amount]) => ({ key, weight: amount.div(mixTotal).toDecimalPlaces(10) })));
  return split.filter((s) => s.amount.gt(0)).map((s) => ({ ownerType: "category" as const, ownerId: s.key, accountType: "category_allocation" as const, direction: "credit" as const, amount: s.amount }));
}

/**
 * Settles a commission payment (the caller holds nothing; this takes the payment's lock): posts the ledger entry, marks the payment and its
 * commissions paid, records what it recovered from the agent's debts, and tells the agent. `byOffsetOnly` is a payment with nothing to send.
 */
export async function settlePaymentInTx(tx: Tx, paymentId: string, opts: { actor: InvestmentEventActor; byOffsetOnly?: boolean; outboundId?: string; ledgerActors?: LedgerActors; paidOn?: Date }): Promise<{ notificationIds: string[] }> {
  const payment = await lockPayment(tx, paymentId);
  if (payment.status === "paid" || payment.status === "settled_by_offset") return { notificationIds: [] };
  if (!["approved", "sent"].includes(payment.status)) throw new ConflictError("This commission payment is not in a state to be settled.");
  const agent = await tx.agentProfile.findUniqueOrThrow({ where: { id: payment.agentId }, select: { userId: true, agentCode: true } });
  const batch = await tx.commissionBatch.findUniqueOrThrow({ where: { id: payment.batchId }, select: { reference: true } });
  if (!payment.taxWithheld.isZero()) throw new Error("A commission payment with tax withheld cannot be settled yet: its tax is not posted anywhere.");

  const recorded = await recordedOffsets(tx, payment.id);
  const newOffset = payment.offsetAmount.minus(recorded);
  const cash = payment.grossAmount.minus(payment.taxWithheld);
  const recoveredNow = newOffset.gt(0) ? await recordOffsetsInTx(tx, { paymentId: payment.id, agentId: payment.agentId, amount: payment.offsetAmount }) : ZERO;
  if (!recoveredNow.equals(newOffset.gt(0) ? newOffset : ZERO)) throw new ConflictError("What this agent owed back no longer covers the amount taken off this payment, so it cannot be settled.");

  const debit = cash.plus(newOffset);
  let ledgerTransactionId: string | null = null;
  if (debit.gt(0)) {
    const postings: PostingInput[] = [{ ownerType: "agent", ownerId: payment.agentId, accountType: "commission_payable", direction: "debit", amount: debit }];
    if (cash.gt(0)) postings.push(...(await cashLegs(tx, payment.id, cash)));
    if (newOffset.gt(0)) postings.push({ ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_share", direction: "credit", amount: newOffset });
    const posted = await postTransaction(tx, {
      idempotencyKey: opts.byOffsetOnly ? `commission_offset:${payment.id}` : `commission_paid:${opts.outboundId ?? payment.paymentTransactionId ?? payment.id}`,
      type: "commission_paid",
      // Only a payment settled by offset at its batch's approval has an approval behind its booking; one the bank delivered is the system's.
      ...opts.ledgerActors,
      sourceType: "commission",
      sourceId: payment.id,
      reference: batch.reference,
      remarks: opts.byOffsetOnly
        ? `Commission of ${usd(payment.commissionAmount)} for agent ${agent.agentCode} settled entirely against ${usd(newOffset)} the agent owed back: nothing was sent, and ${BRAND.company}'s share is restored by the amount recovered.`
        : `Commission payment of ${usd(cash)} to agent ${agent.agentCode} delivered by the bank: what was owed to the agent is cleared and the money has left the pool it was held in${newOffset.gt(0) ? `; ${usd(newOffset)} the agent owed back was withheld and restored to ${BRAND.company}'s share` : ""}.`,
      postings,
    });
    ledgerTransactionId = posted.transaction.id;
  }
  const now = new Date();
  const status = opts.byOffsetOnly || cash.isZero() ? "settled_by_offset" : "paid";
  await tx.commissionPayment.update({ where: { id: payment.id }, data: { status, paidDate: opts.paidOn ?? todayUtc(), ledgerTransactionId: ledgerTransactionId ?? payment.ledgerTransactionId, returnedAt: null, heldReason: null, heldAgentReason: null, updatedAt: now } });
  await setCommissionStatuses(tx, payment.id, { from: ["approved", "accrued", "pending_approval"], to: "paid", event: "paid", actor: opts.actor, extra: { paidAt: now, paidLedgerTransactionId: ledgerTransactionId }, metadata: { paymentId: payment.id, byOffsetOnly: Boolean(opts.byOffsetOnly) } });
  await auditLog(tx, { actor: opts.actor.id ?? SYSTEM_ACTOR_ID, action: "commission_payment_paid", entity: "commission_payment", entityId: payment.id, details: { net: cash.toFixed(2), offset: payment.offsetAmount.toFixed(2), commission: payment.commissionAmount.toFixed(2), byOffsetOnly: Boolean(opts.byOffsetOnly) } });

  const notificationIds = (await notify(tx, { type: "agent.commission_paid", userId: agent.userId, payload: { agentId: payment.agentId } })).notificationIds;
  // A commission whose investment early-exited while this was in flight is now paid: the agent owes it back.
  const behind = await tx.commission.findMany({ where: { paymentId: payment.id }, select: { investmentId: true }, orderBy: { id: "asc" } });
  for (const c of behind) notificationIds.push(...(await reconcileClawbackInTx(tx, c.investmentId, SYSTEM_EVENT_ACTOR)).notificationIds);
  return { notificationIds };
}

registerOutboundSettlement("commission", {
  sendingPaused: isPayoutSendingPaused,

  /**
   * The check just before the transfer is created, from the records as they are now: holds (and sends nothing) if the payment is no longer
   * approved, the agent is not active or is lapsed (and payment waits then), the account is not valid, or its details are not those the
   * approver was shown. Otherwise writes the destination onto the payment (once) and returns it.
   */
  async beforeSend(payment) {
    const row = await prisma.commissionPayment.findUnique({ where: { id: payment.settlesId! }, include: { batch: { select: { status: true, reference: true } } } });
    const hold = (reason: string, code?: CommissionHoldReason) => ({ action: "hold" as const, reason, code });
    if (!row || row.status !== "approved" || row.batch.status !== "approved") return hold("This commission payment is no longer approved to be sent, so it was not sent.");

    const verdict = await evaluatePaymentHold(prisma, row.agentId, { rail: "airwallex" });
    if (verdict.reason) return hold(`Not sent: ${holdReasonText(verdict.reason)}`, verdict.reason);
    const account = verdict.account!;
    const live = verdict.destination!;
    const seen = row.approvedDestination as DestinationFingerprint | null;
    const stored = payment.destination as unknown as OutboundDestination | null;
    if (!seen || !destinationMatches(seen.hash, account, COMMISSION_DESTINATION_PURPOSE) || seen.detailsChangedAt !== live.detailsChangedAt || (stored?.destinationHash && !destinationMatches(stored.destinationHash, account, COMMISSION_DESTINATION_PURPOSE))) {
      return hold(`Not sent: ${holdReasonText("bank_details_changed")}`, "bank_details_changed");
    }
    const destination: OutboundDestination = {
      beneficiary: toBeneficiary(destinationFromInvestorAccount(account, null)),
      reference: `${BRAND.name} commission ${row.batch.reference}`,
      destinationHash: live.hash,
    };
    if (!stored) await prisma.paymentTransaction.updateMany({ where: { id: payment.id, destination: { equals: Prisma.DbNull } }, data: { destination: destination as unknown as Prisma.InputJsonValue } });
    return { action: "send" as const, destination: stored && destinationMatches(stored.destinationHash, account, COMMISSION_DESTINATION_PURPOSE) ? stored : destination };
  },

  /** Paid by hand: the sender's checks again, inside the recording's transaction (payments/manualSettle.ts). */
  async checkManual(tx, payment) {
    const row = await tx.commissionPayment.findUnique({ where: { id: payment.settlesId! }, include: { batch: { select: { status: true } } } });
    if (!row || !(["approved", "failed"] as string[]).includes(row.status) || row.batch.status !== "approved") return { ok: false as const, reason: "This commission payment is no longer approved to be paid." };
    const verdict = await evaluatePaymentHold(tx, row.agentId, { rail: "manual" });
    if (verdict.reason) return { ok: false as const, reason: holdReasonText(verdict.reason) };
    const seen = row.approvedDestination as DestinationFingerprint | null;
    if (!seen || !destinationMatches(seen.hash, verdict.account!, COMMISSION_DESTINATION_PURPOSE) || seen.detailsChangedAt !== verdict.destination!.detailsChangedAt) return { ok: false as const, reason: holdReasonText("bank_details_changed") };
    return { ok: true as const };
  },

  async onHeldBeforeSend(tx, payment, _reason, code) {
    const row = await tx.commissionPayment.findUnique({ where: { id: payment.settlesId! }, include: { agent: { select: { userId: true } } } });
    if (!row || row.status !== "approved") return [];
    const reason = (code as CommissionHoldReason | undefined) ?? "agent_not_active";
    const now = new Date();
    // Held, it carries its full commission again and no offset (it is worked out afresh when the payment is built into a batch again).
    await tx.commissionPayment.update({
      where: { id: row.id },
      data: { status: "held", heldReason: reason, heldAgentReason: null, heldNote: null, heldBy: SYSTEM_ACTOR_ID, heldAt: now, offsetAmount: ZERO, grossAmount: row.commissionAmount, netAmount: row.commissionAmount, paymentTransactionId: null, updatedAt: now },
    });
    await setCommissionStatuses(tx, row.id, { from: ["approved"], to: "accrued", event: "batch_withdrawn", actor: SYSTEM_EVENT_ACTOR, metadata: { why: "held before it was sent", reason } });
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "commission_payment_held", entity: "commission_payment", entityId: row.id, details: { heldReason: reason, at: "send", paymentTransactionId: payment.id } });
    const ids: string[] = [];
    if (AGENT_NOTIFIED_HOLD_REASONS.includes(reason)) ids.push(...(await notify(tx, { type: "agent.commission_held", userId: row.agent.userId, payload: { agentId: row.agentId } })).notificationIds);
    const behind = await tx.commission.findMany({ where: { paymentId: row.id }, select: { investmentId: true }, orderBy: { id: "asc" } });
    for (const c of behind) ids.push(...(await reconcileClawbackInTx(tx, c.investmentId, SYSTEM_EVENT_ACTOR)).notificationIds);
    return ids;
  },

  async onAccepted(tx, payment, transfer: AirwallexTransfer, ctx) {
    const row = await tx.commissionPayment.findUniqueOrThrow({ where: { id: payment.settlesId! }, include: { agent: { select: { userId: true } } } });
    const moved = await tx.commissionPayment.updateMany({ where: { id: row.id, status: { in: ["approved", "failed"] } }, data: { status: "sent", updatedAt: new Date() } });
    if (moved.count === 0) throw new ConflictError("This commission payment is no longer waiting to be sent, so its transfer could not be recorded.");
    const fee = transfer.feeAmount;
    if (fee && fee.gt(0) && (transfer.feeCurrency ?? PLATFORM_CURRENCY) === PLATFORM_CURRENCY) {
      await postTransaction(tx, {
        idempotencyKey: `${BANK_FEE_TRANSACTION_TYPE}:commission:${payment.id}:${attemptOf(payment.requestId)}`,
        type: BANK_FEE_TRANSACTION_TYPE,
        sourceType: "commission",
        sourceId: row.id,
        reference: payment.internalRef ?? undefined,
        remarks: `Bank fee of ${usd(fee)} charged by ${ctx?.via === "manual" ? "the bank" : "Airwallex"} for sending a commission payment. ${BRAND.Company} pays it; the agent still receives the full ${usd(row.netAmount)}.`,
        postings: bankFeePostings(fee),
      });
    }
    // Paid by hand, the agent hears once, when it is recorded as paid (onCompleted).
    if (ctx?.via === "manual") return [];
    return (await notify(tx, { type: "agent.commission_sent", userId: row.agent.userId, payload: { agentId: row.agentId } })).notificationIds;
  },

  async onCompleted(tx, payment, ctx) {
    const row = await tx.commissionPayment.findUniqueOrThrow({ where: { id: payment.settlesId! } });
    if (row.status !== "sent") return [];
    return (await settlePaymentInTx(tx, row.id, { actor: SYSTEM_EVENT_ACTOR, outboundId: payment.id, ledgerActors: ctx?.ledgerActors, paidOn: ctx?.paidOn })).notificationIds;
  },

  /** Refused by Airwallex (or could not be confirmed after the allowed attempts) before it was accepted. Nothing was posted. */
  async onFailed(tx, payment, reason) {
    const moved = await tx.commissionPayment.updateMany({ where: { id: payment.settlesId!, status: "approved" }, data: { status: "failed", updatedAt: new Date() } });
    if (moved.count === 0) return [];
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "commission_payment_failed", entity: "commission_payment", entityId: payment.settlesId!, details: { reason, paymentTransactionId: payment.id } });
    return notifyPaymentsAdmins(tx, "commissions.payment_failed");
  },

  /** Accepted, then failed or cancelled before settling. The cash was never posted, so nothing is undone; the fee stays. */
  async onReturned(tx, payment, reason) {
    const moved = await tx.commissionPayment.updateMany({ where: { id: payment.settlesId!, status: "sent" }, data: { status: "failed", updatedAt: new Date() } });
    if (moved.count === 0) return [];
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "commission_payment_failed", entity: "commission_payment", entityId: payment.settlesId!, details: { reason, paymentTransactionId: payment.id, afterAcceptance: true } });
    return notifyPaymentsAdmins(tx, "commissions.payment_failed");
  },

  /** The bank reported the payment delivered, then took it back: the cash part is mirrored, once. What was recovered from debts stays recovered. */
  async onReturnedAfterCompletion(tx, payment) {
    const row = await tx.commissionPayment.findUniqueOrThrow({ where: { id: payment.settlesId! }, include: { agent: { select: { userId: true } }, batch: { select: { reference: true } } } });
    const cash = row.grossAmount.minus(row.taxWithheld);
    const moved = await tx.commissionPayment.updateMany({
      where: { id: row.id, status: "paid" },
      data: { status: "held", heldReason: "returned_by_bank", heldAgentReason: null, heldNote: null, heldBy: null, heldAt: new Date(), returnedAt: new Date(), paidDate: null, updatedAt: new Date() },
    });
    if (moved.count === 0) return [];
    const original = row.ledgerTransactionId ? await tx.ledgerPosting.findMany({ where: { transactionId: row.ledgerTransactionId }, include: { account: true }, orderBy: { createdAt: "asc" } }) : [];
    if (original.length === 0) throw new Error(`Commission payment ${row.id} was paid without a ledger entry, so its return cannot be mirrored.`);
    // Only the cash comes back: the credits to the categories, against the amount owed to the agent. The part recovered from debts is not undone.
    const credits = original.filter((p) => p.account.accountType === "category_allocation");
    await postTransaction(tx, {
      idempotencyKey: `commission_returned:${payment.id}`,
      type: "commission_returned",
      sourceType: "commission",
      sourceId: row.id,
      reference: row.batch.reference,
      remarks: `The bank returned the commission payment of ${usd(cash)} to agent after reporting it delivered, so the money is back with ${BRAND.company} and what is owed to the agent is restored. The bank fee already charged is not reversed.`,
      postings: [
        ...credits.map((p) => ({ ownerType: p.account.ownerType, ownerId: p.account.ownerId, accountType: p.account.accountType, direction: "debit" as const, amount: p.amount })),
        { ownerType: "agent" as const, ownerId: row.agentId, accountType: "commission_payable" as const, direction: "credit" as const, amount: credits.reduce((t, p) => t.plus(p.amount), ZERO) },
      ],
    });
    await tx.commissionPayment.update({ where: { id: row.id }, data: { ledgerTransactionId: null, paymentTransactionId: null } });
    const now = new Date();
    const rows = await tx.commission.findMany({ where: { paymentId: row.id, status: "paid" }, select: { id: true }, orderBy: { id: "asc" } });
    for (const c of rows) {
      await tx.commission.update({ where: { id: c.id }, data: { status: "accrued", paidAt: null, paidLedgerTransactionId: null, updatedAt: now } });
      await recordCommissionEvent(tx, { commissionId: c.id, type: "payment_returned", from: "paid", to: "accrued", actor: SYSTEM_EVENT_ACTOR, metadata: { paymentId: row.id } });
    }
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "commission_payment_returned", entity: "commission_payment", entityId: row.id, details: { paymentTransactionId: payment.id, net: cash.toFixed(2) } });
    const ids = await notifyPaymentsAdmins(tx, "commissions.payment_returned");
    ids.push(...(await notify(tx, { type: "agent.commission_returned", userId: row.agent.userId, payload: { agentId: row.agentId } })).notificationIds);
    const behind = await tx.commission.findMany({ where: { paymentId: row.id }, select: { investmentId: true }, orderBy: { id: "asc" } });
    for (const c of behind) ids.push(...(await reconcileClawbackInTx(tx, c.investmentId, SYSTEM_EVENT_ACTOR)).notificationIds);
    return ids;
  },
});

