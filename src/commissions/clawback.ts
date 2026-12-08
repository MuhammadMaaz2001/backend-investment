import { Prisma } from "../generated/prisma/client";
import type { Commission, CommissionPayment } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { PLATFORM_CURRENCY, PLATFORM_LEDGER_OWNER_ID } from "../config/constants";
import { postTransaction } from "../ledger/service";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { SYSTEM_EVENT_ACTOR, type InvestmentEventActor } from "../investments/events";
import { isoDay } from "./dates";
import { recordCommissionEvent } from "./events";
import { liveCommissionTotal, paymentAmounts, recordedOffsets } from "./paymentState";

/**
 * Clawback: an investment that EARLY-EXITS inside its commission's clawback period (fixed when the commission was recorded: activation + the
 * clawback months then in force) takes the whole commission back. An early exit after the period leaves it alone. Called in the early exit's
 * own transaction (maturity/commissionHook.ts), and again whenever a payment's state changes under a commission it could not be applied to
 * (reconcile), and by a daily sweep, so the outcome never depends on timing. The rule is derived from the records, so it is safe to run twice.
 *
 *   not yet paid, not in a transfer   the accrual is reversed (DR agent commission_payable / CR bricketx_share), the commission is clawed back,
 *                                     and it leaves the payment it was waiting in (the payment shrinks, or goes if it was its only one)
 *   already paid                      the agent owes it back: a DEBT of the full amount, offset against their later payments (commissions/debts.ts)
 *   in a transfer that is on its way  nothing yet: when that transfer settles the commission is paid and this runs again, and when it fails
 *                                     the commission is unpaid again and this runs again
 * The investor's running total is adjusted separately and by rule (commissions/assess.ts): it needs no step here.
 */

type Tx = Prisma.TransactionClient;
export type ClawbackResult = { outcome: "none" | "reversed" | "debt" | "deferred"; notificationIds: string[] };

const reasonText = (exit: string, until: string, months: number | null) =>
  `The investment ended early, on ${exit}, inside the commission's clawback period${months ? ` of ${months} months` : ""} (which ran until ${until}), so the whole commission is taken back.`;

async function notifyDebt(tx: Tx, commission: Commission, agentUserId: string): Promise<string[]> {
  await notify(tx, { type: "agent.debt_opened", userId: agentUserId, payload: { commissionId: commission.id } });
  return (await notifyMany(tx, { type: "commissions.debt_opened", userIds: await getPaymentsAdminRecipientUserIds(tx), payload: { commissionId: commission.id } })).notificationIds;
}

/** Brings a payment's figures in line after one of its commissions left it. Returns nothing; cancels the payment when nothing is left. */
async function shrinkPaymentInTx(tx: Tx, payment: CommissionPayment): Promise<void> {
  const live = await liveCommissionTotal(tx, payment.id);
  const now = new Date();
  const outboundId = payment.paymentTransactionId;
  if (live.count === 0) {
    if (outboundId) await tx.paymentTransaction.updateMany({ where: { id: outboundId, status: "pending" }, data: { status: "cancelled", failureReason: "Every commission in this payment was taken back before it was sent.", failedAt: now } });
    await tx.commissionPayment.update({ where: { id: payment.id }, data: { status: "cancelled", commissionAmount: new Prisma.Decimal(0), offsetAmount: new Prisma.Decimal(0), grossAmount: new Prisma.Decimal(0), netAmount: new Prisma.Decimal(0), updatedAt: now } });
    return;
  }
  const recorded = await recordedOffsets(tx, payment.id);
  // Keep the offset the approver saw as far as it still fits; never invent a new one here.
  const keep = Prisma.Decimal.max(recorded, Prisma.Decimal.min(payment.offsetAmount, live.total));
  const amounts = paymentAmounts(live.total, keep, new Prisma.Decimal(0), false);
  await tx.commissionPayment.update({ where: { id: payment.id }, data: { ...amounts, updatedAt: now } });
  if (outboundId && payment.status === "approved") {
    if (amounts.netAmount.isZero()) {
      await tx.paymentTransaction.updateMany({ where: { id: outboundId, status: "pending" }, data: { status: "cancelled", failureReason: "What is due was taken off what the agent owes back, so nothing is sent.", failedAt: now } });
    } else {
      await tx.paymentTransaction.updateMany({ where: { id: outboundId, status: "pending" }, data: { amount: amounts.netAmount } });
    }
  }
}

/** Whether a payment's transfer can still be changed: approved with its transfer queued and nobody sending it this moment. */
async function transferIsEditable(tx: Tx, payment: CommissionPayment): Promise<boolean> {
  if (payment.status !== "approved" || !payment.paymentTransactionId) return false;
  const row = await tx.paymentTransaction.findUnique({ where: { id: payment.paymentTransactionId }, select: { status: true, sendClaimedAt: true } });
  return row?.status === "pending" && row.sendClaimedAt === null;
}

export async function reconcileClawbackInTx(tx: Tx, investmentId: string, actor: InvestmentEventActor = SYSTEM_EVENT_ACTOR): Promise<ClawbackResult> {
  const none: ClawbackResult = { outcome: "none", notificationIds: [] };
  const inv = await tx.investment.findUnique({ where: { id: investmentId }, select: { originalMaturityDate: true, maturityDate: true, internalRef: true } });
  if (!inv?.originalMaturityDate || !inv.maturityDate) return none; // not an early exit
  const found = await tx.commission.findUnique({ where: { investmentId }, select: { id: true } });
  if (!found) return none;
  await tx.$queryRaw`SELECT id FROM commissions WHERE id = ${found.id}::uuid FOR UPDATE`;
  const commission = await tx.commission.findUniqueOrThrow({ where: { id: found.id }, include: { agent: { select: { userId: true } }, assessment: { select: { rules: true } } } });
  if (commission.status === "clawed_back") return none;
  const exit = isoDay(inv.maturityDate);
  const until = isoDay(commission.clawbackUntil);
  if (exit > until) return none; // after the period: the commission stays
  const months = Number(((commission.assessment.rules as { clawbackMonths?: number } | null)?.clawbackMonths) ?? NaN);
  const reason = reasonText(exit, until, Number.isFinite(months) ? months : null);
  const now = new Date();
  const base = { clawedBackAt: now, clawbackReason: reason, updatedAt: now };
  const notificationIds: string[] = [];

  if (commission.status === "paid") {
    const debt = await tx.commissionDebt.create({ data: { agentId: commission.agentId, commissionId: commission.id, amount: commission.amount, reason, createdAt: now, updatedAt: now } });
    await tx.commission.update({ where: { id: commission.id }, data: { status: "clawed_back", paidAt: null, ...base } });
    await recordCommissionEvent(tx, { commissionId: commission.id, type: "clawed_back", from: "paid", to: "clawed_back", actor, metadata: { investmentId, paidAt: commission.paidAt?.toISOString() ?? null, debtId: debt.id } });
    await recordCommissionEvent(tx, { commissionId: commission.id, type: "debt_opened", actor, metadata: { debtId: debt.id, amount: commission.amount.toFixed(2) } });
    await auditLog(tx, { actor: actor.id, action: "commission_clawed_back", entity: "commission", entityId: commission.id, details: { investmentId, mode: "debt", amount: commission.amount.toFixed(2), debtId: debt.id, exitDate: exit, clawbackUntil: until } });
    await notify(tx, { type: "agent.commission_clawed_back", userId: commission.agent.userId, payload: { commissionId: commission.id } });
    notificationIds.push(...(await notifyDebt(tx, commission, commission.agent.userId)));
    return { outcome: "debt", notificationIds };
  }

  // Not paid: is it in a transfer that cannot be changed?
  const payment = commission.paymentId ? await tx.commissionPayment.findUnique({ where: { id: commission.paymentId } }) : null;
  if (payment) {
    await tx.$queryRaw`SELECT id FROM commission_payments WHERE id = ${payment.id}::uuid FOR UPDATE`;
    const locked = await tx.commissionPayment.findUniqueOrThrow({ where: { id: payment.id } });
    const editable = ["scheduled", "held", "pending_approval", "cancelled"].includes(locked.status) || (await transferIsEditable(tx, locked));
    if (!editable) return { outcome: "deferred", notificationIds };
  }

  const posted = await postTransaction(tx, {
    idempotencyKey: `commission_clawback:${commission.id}`,
    type: "commission_clawback",
    sourceType: "commission",
    sourceId: commission.id,
    reference: inv.internalRef,
    remarks: `Commission of ${PLATFORM_CURRENCY} ${commission.amount.toFixed(2)} for investment ${inv.internalRef} taken back before it was paid: ${reason}`,
    postings: [
      { ownerType: "agent", ownerId: commission.agentId, accountType: "commission_payable", direction: "debit", amount: commission.amount },
      { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_share", direction: "credit", amount: commission.amount },
    ],
  });
  await tx.commission.update({ where: { id: commission.id }, data: { status: "clawed_back", clawbackLedgerTransactionId: posted.transaction.id, ...base } });
  await recordCommissionEvent(tx, { commissionId: commission.id, type: "clawed_back", from: commission.status, to: "clawed_back", actor, metadata: { investmentId, mode: "reversed", paymentId: payment?.id ?? null } });
  await auditLog(tx, { actor: actor.id, action: "commission_clawed_back", entity: "commission", entityId: commission.id, details: { investmentId, mode: "reversed", amount: commission.amount.toFixed(2), exitDate: exit, clawbackUntil: until } });
  await notify(tx, { type: "agent.commission_clawed_back", userId: commission.agent.userId, payload: { commissionId: commission.id } });
  if (payment && payment.status !== "cancelled") {
    const current = await tx.commissionPayment.findUniqueOrThrow({ where: { id: payment.id } });
    await shrinkPaymentInTx(tx, current);
    // Everything due was taken off what the agent owes: nothing is left to send, so the payment settles here.
    const after = await tx.commissionPayment.findUniqueOrThrow({ where: { id: payment.id } });
    if (after.status === "approved" && after.netAmount.isZero() && after.commissionAmount.gt(0)) {
      const { settlePaymentInTx } = await import("./settlement");
      notificationIds.push(...(await settlePaymentInTx(tx, after.id, { actor, byOffsetOnly: true })).notificationIds);
    }
  }
  return { outcome: "reversed", notificationIds };
}

/** Used by the early exit (maturity/commissionHook.ts) and the sweep. Dispatches nothing: the caller owns the transaction. */
export async function clawBackForEarlyExitInTx(tx: Tx, investmentId: string, actor: InvestmentEventActor): Promise<string[]> {
  return (await reconcileClawbackInTx(tx, investmentId, actor)).notificationIds;
}

/**
 * Backstop: finds every commission whose investment early-exited inside its clawback period and has not been clawed back, and applies the rule.
 * Normally empty; it exists for the case where a transfer that deferred a clawback has since settled or failed.
 */
export async function sweepClawbacks(): Promise<{ applied: number; deferred: number }> {
  const candidates = await prisma.$queryRaw<{ investment_id: string }[]>`
    SELECT c.investment_id
    FROM commissions c
    JOIN investments i ON i.id = c.investment_id
    WHERE c.status <> 'clawed_back' AND i.original_maturity_date IS NOT NULL AND i.maturity_date IS NOT NULL AND i.maturity_date <= c.clawback_until
    ORDER BY c.created_at ASC`;
  const result = { applied: 0, deferred: 0 };
  for (const { investment_id } of candidates) {
    const done = await prisma.$transaction((tx) => reconcileClawbackInTx(tx, investment_id));
    await enqueueDispatch(done.notificationIds);
    if (done.outcome === "reversed" || done.outcome === "debt") result.applied += 1;
    else if (done.outcome === "deferred") result.deferred += 1;
  }
  return result;
}

