import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import type { Withdrawal, WithdrawalHoldReason, WithdrawalStatus } from "../generated/prisma/client";
import { AppError, ConflictError, NotFoundError, ValidationError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { NO_PAYMENT_VIEW, manualViewsFor } from "../payments/manualView";
import { postTransaction } from "../ledger/service";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { registerApprovalAction, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry } from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { approvalDeciderActor } from "../investments/events";
import { createOutboundPaymentInTx, retryOutboundPayment } from "../payments/outbound";
import { revalidateInvestmentDestination } from "../payments/revalidateDestination";
import { enqueueDispatch } from "../notifications/service";
import { maskReference, shapeFromAccount } from "../investors/bank/account";
import { accountForInvestment } from "../payments/destinationCheck";
import { MATURITY_APPROVER_ROLES, PAYMENTS_ADMIN_ROLES, PLATFORM_CURRENCY, SYSTEM_ACTOR_ID } from "../config/constants";
import { settlementBalance } from "./availability";
import { evaluateWithdrawalHold, isHeldBeforeApproval, storedDestinationOf, withdrawalHoldText, type StoredDestination } from "./holds";
import { investorHoldMessage } from "../lib/investorHoldReason";
import type { HoldWithdrawalInput, ListWithdrawalsQuery, NoteInput, RaiseWithdrawalInput } from "./adminSchema";

/**
 * Withdrawing a settled investment's principal (Slice 5). An admin raises it for what is left of the amount due, a second admin (or the
 * super admin directly) approves it, and the shared outbound path (payments/outbound.ts) sends the transfer; the ledger follows the money:
 *
 *   approved   DR investor withdrawable / CR investor pending_withdrawal      the money is set aside: it can no longer be withdrawn twice or reinvested
 *   accepted   a separate bank_fee entry for what Airwallex charged           the company bears it; the investor receives the whole amount
 *   settled    DR investor pending_withdrawal / CR category_allocation        (the transfer settled) the money has left the pool, by the investment's weights
 *   returned   the settled posting mirrored                                   the bank sent a paid one back
 * Nothing is posted when it is raised, so a rejected or withdrawn request leaves no trace in the ledger. Profit is never withdrawn here:
 * it leaves through payouts, on the investor's schedule.
 */

type Tx = Prisma.TransactionClient;
const usd = (d: Prisma.Decimal) => `${PLATFORM_CURRENCY} ${d.toFixed(2)}`;
const todayUtc = () => new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export interface WithdrawalActor {
  adminId: string;
  roles: string[];
  ip?: string | null;
}

/**
 * A withdrawal whose approval was rejected is marked rejected the next time anyone looks (there is no rejection hook): the money never moved.
 * That includes one an administrator held while it waited (held with no earmark): rejecting is still allowed, and the hold ends with it.
 */
export async function settleRejectedWithdrawals(): Promise<void> {
  await prisma.$executeRaw`
    UPDATE withdrawals SET status = 'rejected', held_reason = NULL, held_note = NULL, held_investor_reason = NULL, held_by = NULL, held_at = NULL, updated_at = ${new Date()}
    WHERE (status = 'pending_approval' OR (status = 'held' AND earmark_ledger_transaction_id IS NULL))
      AND approval_request_id IN (SELECT id FROM approval_requests WHERE status = 'rejected')
  `;
}

// ---------- raising ----------

export async function raiseWithdrawal(actor: WithdrawalActor, investmentId: string, input: RaiseWithdrawalInput) {
  await settleRejectedWithdrawals();

  let outcome: { withdrawalId: string; approvalRequestId: string; notificationIds: string[]; afterCommit?: () => Promise<void> };
  try {
    outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;
      const inv = await tx.investment.findUnique({ where: { id: investmentId } });
      if (!inv) throw new NotFoundError("Investment");
      const settlement = await tx.maturitySettlement.findFirst({ where: { investmentId, status: "settled" } });
      if (!settlement) throw new ConflictError("This investment has not been settled yet, so there is nothing to withdraw.");
      if (inv.status !== "matured") throw new ConflictError("This investment is not waiting to be paid out.");

      const balance = await settlementBalance(tx, settlement);
      if (balance.remaining.lte(0)) throw new ConflictError(balance.withdrawn.gt(0) ? "A withdrawal for this investment is already in progress or has been paid." : "Nothing is left to withdraw from this investment.");
      if (input.amount && !new Prisma.Decimal(input.amount).equals(balance.remaining)) {
        throw new ValidationError({
          field: "amount",
          message: `A withdrawal pays out everything that is left, ${usd(balance.remaining)}. To take less, set aside the rest for a reinvestment first.`,
          remaining: balance.remaining.toFixed(2),
        });
      }
      const amount = balance.remaining;

      const withdrawable = await tx.ledgerAccount.findUnique({
        where: { ownerType_ownerId_accountType_currency: { ownerType: "investor", ownerId: inv.investorId, accountType: "withdrawable", currency: PLATFORM_CURRENCY } },
        select: { balance: true },
      });
      if (!withdrawable || withdrawable.balance.lt(amount)) throw new ConflictError("The investor's withdrawable balance in the ledger is lower than this withdrawal. Ask the finance team to check the ledger.");

      const verdict = await evaluateWithdrawalHold(tx, { investmentId, approved: null });
      if (verdict.reason === "compliance") throw new ConflictError(withdrawalHoldText("compliance"));
      if (verdict.reason) throw new AppError(422, "WITHDRAWAL_DESTINATION_NOT_READY", withdrawalHoldText(verdict.reason));
      const destination = verdict.live!;

      const now = new Date();
      const approvalRequestId = randomUUID();
      const withdrawal = await tx.withdrawal.create({
        data: {
          investorId: inv.investorId,
          investmentId,
          settlementId: settlement.id,
          amount,
          currency: PLATFORM_CURRENCY,
          kind: "principal",
          status: "pending_approval",
          requestedDate: todayUtc(),
          requestedBy: actor.adminId,
          approvalRequestId,
          approvedDestination: destination as unknown as Prisma.InputJsonValue,
          note: input.note ?? null,
          createdAt: now,
          updatedAt: now,
        },
      });
      await auditLog(tx, { actor: actor.adminId, action: "withdrawal_raised", entity: "withdrawal", entityId: withdrawal.id, details: { investmentId, settlementId: settlement.id, amount: amount.toFixed(2), approvalRequestId }, ip: actor.ip ?? undefined });
      const approval = await raiseApprovalRequestInTx(
        tx,
        actor.adminId,
        actor.roles,
        {
          requestId: approvalRequestId,
          entityType: "withdrawal",
          action: "send",
          entityId: withdrawal.id,
          requestedAmount: amount.toString(),
          remarks: `Pay ${usd(amount)} of principal on investment ${inv.internalRef} to the investor's bank account.`,
          payload: { withdrawalId: withdrawal.id, investmentId, settlementId: settlement.id, amount: amount.toFixed(2), accountReference: destination.accountReference },
        },
        { ip: actor.ip },
      );
      return { withdrawalId: withdrawal.id, approvalRequestId, notificationIds: approval.notificationIds, afterCommit: approval.afterCommit };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError("A withdrawal for this investment is already in progress.");
    throw err;
  }
  await enqueueDispatch(outcome.notificationIds);
  await runAfterCommit(outcome.afterCommit);
  const detail = await getWithdrawal(outcome.withdrawalId);
  return { withdrawal: detail.withdrawal, approvalRequestId: outcome.approvalRequestId };
}

// ---------- the approval ----------

async function executeWithdrawal(tx: Tx, ctx: ApprovalExecutionContext): Promise<void> {
  // Locked, so a hold placed at this very moment either lands first (and is seen here) or finds the withdrawal already approved.
  const w = await lockWithdrawal(tx, ctx.entityId);
  if (w.approvalRequestId !== ctx.requestId) throw new ConflictError("This approval is not the one raised for this withdrawal.");
  if (isHeldBeforeApproval(w)) throw new ConflictError("This withdrawal is on hold. Release the hold first, then approve it.");
  if (w.status !== "pending_approval") throw new ConflictError("This withdrawal is no longer waiting for approval.");

  await tx.$queryRaw`SELECT id FROM investments WHERE id = ${w.investmentId}::uuid FOR UPDATE`;
  const inv = await tx.investment.findUniqueOrThrow({ where: { id: w.investmentId } });
  if (inv.status !== "matured") throw new ConflictError("This investment is not waiting to be paid out any more.");
  const settlement = await tx.maturitySettlement.findUniqueOrThrow({ where: { id: w.settlementId } });
  if (settlement.status !== "settled") throw new ConflictError("This investment's settlement is not in place.");
  const balance = await settlementBalance(tx, settlement, w.id);
  if (!balance.remaining.equals(w.amount)) throw new ConflictError("What is left to withdraw from this investment has changed since this was raised. Cancel it and raise it again.");

  const withdrawable = await tx.ledgerAccount.findUnique({
    where: { ownerType_ownerId_accountType_currency: { ownerType: "investor", ownerId: inv.investorId, accountType: "withdrawable", currency: PLATFORM_CURRENCY } },
    select: { balance: true },
  });
  if (!withdrawable || withdrawable.balance.lt(w.amount)) throw new ConflictError("The investor's withdrawable balance in the ledger is lower than this withdrawal.");

  // The approver approved a destination; if it is not the one that stands now, or anything else would hold it, say so in plain words and decide nothing.
  const verdict = await evaluateWithdrawalHold(tx, { investmentId: inv.id, approved: w.approvedDestination as unknown as StoredDestination | null });
  if (verdict.reason) throw new ConflictError(withdrawalHoldText(verdict.reason));

  const earmark = await postTransaction(tx, {
    idempotencyKey: `withdrawal_approved:${w.id}`,
    type: "withdrawal_approved",
    ...(await approvalLedgerActors(tx, ctx.requestId)),
    sourceType: "withdrawal",
    sourceId: w.id,
    reference: inv.internalRef,
    remarks: `A withdrawal of ${usd(w.amount)} of principal on investment ${inv.internalRef} was approved: the money is set aside for the transfer and can no longer be withdrawn or reinvested.`,
    postings: [
      { ownerType: "investor", ownerId: inv.investorId, accountType: "withdrawable", direction: "debit", amount: w.amount },
      { ownerType: "investor", ownerId: inv.investorId, accountType: "pending_withdrawal", direction: "credit", amount: w.amount },
    ],
  });
  // Queued with no destination: where it goes is decided, from the records as they are, just before it is sent (withdrawals/settlement.ts).
  const payment = await createOutboundPaymentInTx(tx, { amount: w.amount, currency: w.currency, settlesType: "withdrawal", settlesId: w.id, internalRef: inv.internalRef, destination: null });
  const now = new Date();
  const moved = await tx.withdrawal.updateMany({
    where: { id: w.id, status: "pending_approval" },
    data: { status: "approved", approvedDate: todayUtc(), paymentTransactionId: payment.id, earmarkLedgerTransactionId: earmark.transaction.id, updatedAt: now },
  });
  if (moved.count === 0) throw new ConflictError("This withdrawal is no longer waiting for approval.");
  const decider = await approvalDeciderActor(tx, ctx.requestId);
  await auditLog(tx, { actor: decider.id ?? SYSTEM_ACTOR_ID, action: "withdrawal_approved", entity: "withdrawal", entityId: w.id, details: { approvalRequestId: ctx.requestId, amount: w.amount.toFixed(2), paymentTransactionId: payment.id } });
}

async function resolveWithdrawalSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const rows = await db.withdrawal.findMany({
    where: { id: { in: entries.map((e) => e.entityId) } },
    include: {
      investment: { select: { id: true, internalRef: true, package: { select: { name: true } } } },
      investor: { select: { id: true, fullName: true, investorRfid: true, user: { select: { email: true } } } },
    },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const r = byId.get(entry.entityId);
    if (!r) continue;
    const seen = r.approvedDestination as unknown as StoredDestination | null;
    out.set(entry.key, {
      investorId: r.investor.id,
      investorName: r.investor.fullName,
      investorEmail: r.investor.user.email,
      investorRfid: r.investor.investorRfid,
      investmentId: r.investment.id,
      internalRef: r.investment.internalRef,
      packageName: r.investment.package.name,
      accountLast4: seen?.accountReference ?? null,
      accountDetailsChangedAt: seen?.detailsChangedAt ?? null,
      accountDetailsNote: seen?.detailsChangedAt ? `The investor's bank details were last changed on ${seen.detailsChangedAt.slice(0, 10)}.` : null,
      accountChangedAfterRaised: null,
      amount: r.amount.toFixed(2),
      currency: r.currency,
    });
  }
  return out;
}

async function computeWithdrawalFingerprint(tx: Tx, withdrawalId: string): Promise<string> {
  const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId }, include: { investment: { select: { status: true } }, settlement: { select: { status: true, amountDue: true } } } });
  if (!w) return "missing";
  const seen = w.approvedDestination as unknown as StoredDestination | null;
  // A hold placed while it waits does not change what the approver is asked to approve: it reaches execute(), which refuses it in plain words.
  const status = isHeldBeforeApproval(w) ? "pending_approval" : w.status;
  return [status, w.investment.status, w.settlement.status, w.settlement.amountDue.toFixed(2), w.amount.toFixed(2), seen?.hash ?? "none"].join(":");
}

async function describeWithdrawal(withdrawalId: string): Promise<Record<string, unknown> | null> {
  const w = await prisma.withdrawal.findUnique({ where: { id: withdrawalId }, include: { investment: { select: { internalRef: true } }, investor: { select: { fullName: true } } } });
  if (!w) return null;
  const account = await prisma.investment.findUnique({ where: { id: w.investmentId } }).then((inv) => (inv ? accountForInvestment(prisma, inv) : null));
  const bank = account ? shapeFromAccount(account).bankDetails : null;
  const seen = w.approvedDestination as unknown as StoredDestination | null;
  return {
    internalRef: w.investment.internalRef,
    investorName: w.investor.fullName,
    amount: w.amount.toFixed(2),
    currency: w.currency,
    paidTo: account ? { accountHolder: account.legalName, bankName: bank?.bankName ?? null, bankCountry: bank?.country ?? null, accountReference: seen?.accountReference ?? null } : null,
    bankDetailsLastChangedAt: seen?.detailsChangedAt ?? null,
  };
}

registerApprovalAction({
  entityType: "withdrawal",
  action: "send",
  movesMoney: true,
  summary: "Pays an investor the principal of a settled investment, by an outgoing bank transfer to their validated bank account. The money is set aside when this is approved and sent right after; it can no longer be withdrawn twice or reinvested.",
  raiserRoles: PAYMENTS_ADMIN_ROLES,
  approverRoles: MATURITY_APPROVER_ROLES,
  computeFingerprint: computeWithdrawalFingerprint,
  describe: (entityId) => describeWithdrawal(entityId),
  resolveSubjects: resolveWithdrawalSubjects,
  execute: async (tx, ctx) => {
    await executeWithdrawal(tx, ctx);
  },
  // Raising it changed nothing else, so withdrawing the request just cancels the withdrawal (held while it waited or not) and frees the money for another.
  onWithdrawn: async (tx, ctx) => {
    await tx.withdrawal.updateMany({
      where: { id: ctx.entityId, OR: [{ status: "pending_approval" }, { status: "held", earmarkLedgerTransactionId: null }] },
      data: { status: "cancelled", heldReason: null, heldNote: null, heldInvestorReason: null, heldBy: null, heldAt: null, updatedAt: new Date() },
    });
  },
});

// ---------- what a person may do to one ----------

async function lockWithdrawal(tx: Tx, id: string): Promise<Withdrawal> {
  await tx.$queryRaw`SELECT id FROM withdrawals WHERE id = ${id}::uuid FOR UPDATE`;
  const w = await tx.withdrawal.findUnique({ where: { id } });
  if (!w) throw new NotFoundError("Withdrawal");
  return w;
}
const ctxIp = (ip?: string | null) => ({ ip: ip ?? undefined });

/**
 * Stop a withdrawal that has not been sent. Waiting for its approval: it is held where it stands (nothing is set aside yet, nothing is queued),
 * the approval cannot be given until it is released, and rejecting or withdrawing the request still works. Approved: its queued transfer is
 * taken out of the queue, only while nobody is sending it, and the money stays set aside.
 */
export async function holdWithdrawal(actorId: string, id: string, input: HoldWithdrawalInput, ctx: { ip?: string | null } = {}) {
  await settleRejectedWithdrawals();
  await prisma.$transaction(async (tx) => {
    const w = await lockWithdrawal(tx, id);
    if (w.status !== "approved" && w.status !== "pending_approval") throw new ConflictError(w.status === "held" ? "This withdrawal is already held." : "Only a withdrawal that has not been sent can be held.");
    if (w.status === "approved" && w.paymentTransactionId) {
      const cancelled = await tx.paymentTransaction.updateMany({
        where: { id: w.paymentTransactionId, status: "pending", sendClaimedAt: null },
        data: { status: "cancelled", failureReason: "Held by an administrator before it was sent.", failedAt: new Date() },
      });
      if (cancelled.count === 0) throw new ConflictError("This withdrawal is being sent right now, so it can't be held. Try again in a moment; if it was sent it can no longer be held.");
    }
    const now = new Date();
    await tx.withdrawal.update({ where: { id }, data: { status: "held", heldReason: "admin_hold", heldNote: input.note, heldInvestorReason: input.investorReason, heldBy: actorId, heldAt: now, updatedAt: now } });
    await auditLog(tx, { actor: actorId, action: "withdrawal_held_by_admin", entity: "withdrawal", entityId: id, details: { note: input.note, investorReason: input.investorReason, from: w.status, approvalRequestId: w.approvalRequestId }, ...ctxIp(ctx.ip) });
  });
  return getWithdrawal(id);
}

/**
 * Let a held withdrawal go: its cause is looked at again NOW, and if it still stands nothing is released. A withdrawal the bank sent back
 * is released only after the investor's bank details pass a fresh check with the bank network (outside any transaction). A change to
 * the bank details after approval cannot be released at all: cancel the withdrawal and raise a new one, so an approver sees the new
 * details. Releasing queues a new transfer; the sender picks it up.
 */
export async function releaseWithdrawal(actorId: string, id: string, input: NoteInput, ctx: { ip?: string | null } = {}) {
  await settleRejectedWithdrawals();
  const before = await prisma.withdrawal.findUnique({ where: { id } });
  if (!before) throw new NotFoundError("Withdrawal");
  if (before.status === "held" && before.heldReason === "bank_details_changed") throw new ConflictError(withdrawalHoldText("bank_details_changed"));
  const revalidated = before.status === "held" && before.heldReason === "returned_by_bank" ? await revalidateInvestmentDestination(before.investmentId, "withdrawal") : null;

  await prisma.$transaction(async (tx) => {
    const w = await lockWithdrawal(tx, id);
    if (w.status !== "held") throw new ConflictError("Only a held withdrawal can be released.");
    if (w.heldReason === "bank_details_changed") throw new ConflictError(withdrawalHoldText("bank_details_changed"));
    if (isHeldBeforeApproval(w)) {
      // Back to waiting for its approval, exactly as raised. The approver is shown the destination as it stands then; execute() checks it again.
      const now = new Date();
      await tx.withdrawal.update({ where: { id }, data: { status: "pending_approval", heldReason: null, heldNote: null, heldInvestorReason: null, heldBy: null, heldAt: null, updatedAt: now } });
      await auditLog(tx, {
        actor: actorId,
        action: "withdrawal_released",
        entity: "withdrawal",
        entityId: id,
        details: { note: input.note, wasHeldFor: w.heldReason, heldBy: w.heldBy, heldNote: w.heldNote, heldAt: w.heldAt ? w.heldAt.toISOString() : null, backToApproval: true, approvalRequestId: w.approvalRequestId },
        ...ctxIp(ctx.ip),
      });
      return;
    }
    if (w.heldReason === "returned_by_bank" && !revalidated) throw new ConflictError("This withdrawal's hold changed while it was being checked. Try again.");
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${w.investmentId}::uuid FOR UPDATE`;
    const verdict = await evaluateWithdrawalHold(tx, { investmentId: w.investmentId, approved: w.approvedDestination as unknown as StoredDestination | null });
    if (verdict.reason) throw new ConflictError(`It cannot be released yet: ${withdrawalHoldText(verdict.reason)}`);

    const inv = await tx.investment.findUniqueOrThrow({ where: { id: w.investmentId }, select: { internalRef: true } });
    const payment = await createOutboundPaymentInTx(tx, { amount: w.amount, currency: w.currency, settlesType: "withdrawal", settlesId: w.id, internalRef: inv.internalRef, destination: null });
    const now = new Date();
    await tx.withdrawal.update({ where: { id }, data: { status: "approved", heldReason: null, heldNote: null, heldInvestorReason: null, heldBy: null, heldAt: null, paymentTransactionId: payment.id, updatedAt: now } });
    await auditLog(tx, {
      actor: actorId,
      action: "withdrawal_released",
      entity: "withdrawal",
      entityId: id,
      details: { note: input.note, wasHeldFor: w.heldReason, heldBy: w.heldBy, heldNote: w.heldNote, heldAt: w.heldAt ? w.heldAt.toISOString() : null, bankDetailsRevalidated: revalidated, paymentTransactionId: payment.id },
      ...ctxIp(ctx.ip),
    });
  });
  return getWithdrawal(id);
}

/** Send a failed transfer again, to the account it was approved for (the check before sending still applies). Never automatic. */
export async function retryWithdrawal(actorId: string, id: string, ctx: { ip?: string | null } = {}) {
  const w = await prisma.withdrawal.findUnique({ where: { id } });
  if (!w) throw new NotFoundError("Withdrawal");
  if (w.status !== "failed" || !w.paymentTransactionId) throw new ConflictError("Only a withdrawal whose transfer failed can be retried.");
  await prisma.$transaction(async (tx) => {
    const moved = await tx.withdrawal.updateMany({ where: { id, status: "failed" }, data: { status: "approved", updatedAt: new Date() } });
    if (moved.count === 0) throw new ConflictError("Only a withdrawal whose transfer failed can be retried.");
    await auditLog(tx, { actor: actorId, action: "withdrawal_retried", entity: "withdrawal", entityId: id, details: { paymentTransactionId: w.paymentTransactionId }, ...ctxIp(ctx.ip) });
  });
  try {
    await retryOutboundPayment(w.paymentTransactionId);
  } catch (err) {
    await prisma.withdrawal.updateMany({ where: { id, status: "approved" }, data: { status: "failed", updatedAt: new Date() } });
    throw err;
  }
  return getWithdrawal(id);
}

/**
 * Give up on a withdrawal that failed or is held: the money set aside goes back to the investor's withdrawable balance, and a new
 * withdrawal (with a new approval, to wherever the bank details now are) can be raised. Both the payment and the money must be at rest.
 */
export async function cancelWithdrawal(actorId: string, id: string, input: NoteInput, ctx: { ip?: string | null } = {}) {
  await prisma.$transaction(async (tx) => {
    const w = await lockWithdrawal(tx, id);
    if (w.status !== "failed" && w.status !== "held") throw new ConflictError("Only a withdrawal that failed or is held can be cancelled.");
    if (isHeldBeforeApproval(w)) throw new ConflictError("This withdrawal has not been approved, so no money is set aside for it. Release the hold, then withdraw its approval request or have it rejected.");
    const payment = w.paymentTransactionId ? await tx.paymentTransaction.findUnique({ where: { id: w.paymentTransactionId } }) : null;
    if (payment && !["failed", "cancelled"].includes(payment.status)) throw new ConflictError("Its transfer is still queued or with the bank, so it can't be cancelled. Hold it first, or wait for the outcome.");
    const inv = await tx.investment.findUniqueOrThrow({ where: { id: w.investmentId }, select: { internalRef: true, investorId: true } });
    await postTransaction(tx, {
      idempotencyKey: `withdrawal_cancelled:${w.id}`,
      type: "withdrawal_cancelled",
      sourceType: "withdrawal",
      sourceId: w.id,
      reference: inv.internalRef,
      remarks: `A withdrawal of ${usd(w.amount)} of principal on investment ${inv.internalRef} was cancelled: the money set aside for it is back in the investor's withdrawable balance.`,
      postings: [
        { ownerType: "investor", ownerId: inv.investorId, accountType: "pending_withdrawal", direction: "debit", amount: w.amount },
        { ownerType: "investor", ownerId: inv.investorId, accountType: "withdrawable", direction: "credit", amount: w.amount },
      ],
    });
    await tx.withdrawal.update({ where: { id }, data: { status: "cancelled", heldReason: null, updatedAt: new Date() } });
    await auditLog(tx, { actor: actorId, action: "withdrawal_cancelled", entity: "withdrawal", entityId: id, details: { note: input.note, wasStatus: w.status, wasHeldFor: w.heldReason }, ...ctxIp(ctx.ip) });
  });
  return getWithdrawal(id);
}

// ---------- reading ----------

const INCLUDE = {
  investor: { select: { id: true, fullName: true, investorRfid: true } },
  investment: { select: { id: true, internalRef: true, investingAccountId: true, investorId: true } },
  paymentTransaction: { select: { id: true, status: true, failureReason: true, sendAttempts: true, submittedAt: true, completedAt: true, channel: true, airwallexRef: true, sendClaimedAt: true, paidOn: true, sendingAccount: true, bankReference: true, fees: true, manualNote: true, manualRecordedBy: true, manualRequestId: true } },
} satisfies Prisma.WithdrawalInclude;
type Row = Prisma.WithdrawalGetPayload<{ include: typeof INCLUDE }>;

type ManualViews = Awaited<ReturnType<typeof manualViewsFor>>;

function view(row: Row, actors: Map<string, { id: string; name: string | null; email: string | null }>, destination: Record<string, unknown> | null, manualViews: ManualViews) {
  const seen = row.approvedDestination as unknown as StoredDestination | null;
  return {
    id: row.id,
    status: row.status as WithdrawalStatus,
    investmentId: row.investmentId,
    internalRef: row.investment.internalRef,
    settlementId: row.settlementId,
    investor: { id: row.investor.id, fullName: row.investor.fullName, rfid: row.investor.investorRfid },
    amount: row.amount.toFixed(2),
    currency: row.currency,
    heldReason: (row.heldReason ?? null) as WithdrawalHoldReason | null,
    heldReasonText: row.heldReason ? withdrawalHoldText(row.heldReason) : null,
    heldNote: row.heldNote,
    heldInvestorReason: row.heldInvestorReason,
    heldInvestorMessage: investorHoldMessage(row),
    heldBy: actorOf(row.heldBy, actors),
    heldAt: row.heldAt?.toISOString() ?? null,
    heldBeforeApproval: isHeldBeforeApproval(row),
    requestedBy: actorOf(row.requestedBy, actors),
    approvalRequestId: row.approvalRequestId,
    requestedDate: row.requestedDate ? isoDay(row.requestedDate) : null,
    approvedDate: row.approvedDate ? isoDay(row.approvedDate) : null,
    paidDate: row.paidDate ? isoDay(row.paidDate) : null,
    returnedAt: row.returnedAt?.toISOString() ?? null,
    note: row.note,
    payment: row.paymentTransaction
      ? { id: row.paymentTransaction.id, ...(manualViews.get(row.paymentTransaction.id) ?? NO_PAYMENT_VIEW), status: row.paymentTransaction.status, failureReason: row.paymentTransaction.failureReason, attempts: row.paymentTransaction.sendAttempts, submittedAt: row.paymentTransaction.submittedAt?.toISOString() ?? null, completedAt: row.paymentTransaction.completedAt?.toISOString() ?? null }
      : null,
    approvedDestination: seen ? { accountId: seen.accountId, detailsChangedAt: seen.detailsChangedAt, accountReference: seen.accountReference } : null,
    destinationNow: destination,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Where the investment's payouts and withdrawals go right now, masked: the holder, the bank, the last four characters and whether the bank network accepted it. */
async function destinationNow(row: Row): Promise<Record<string, unknown> | null> {
  const account = await accountForInvestment(prisma, row.investment);
  if (!account) return null;
  const shape = shapeFromAccount(account);
  return {
    accountId: account.id,
    accountHolder: account.legalName,
    bankName: shape.bankDetails.bankName ?? null,
    bankCountry: shape.bankDetails.country ?? null,
    accountReference: maskReference(shape.bankDetails.iban ?? shape.bankDetails.accountNumber ?? null),
    validationStatus: account.validationStatus,
    detailsChangedAt: account.detailsChangedAt ? account.detailsChangedAt.toISOString() : null,
  };
}

export function buildWithdrawalsWhere(query: Partial<Pick<ListWithdrawalsQuery, "status" | "investmentId" | "investorId" | "needsAttention">>): Prisma.WithdrawalWhereInput {
  const and: Prisma.WithdrawalWhereInput[] = [];
  if (query.status && query.status !== "all") and.push({ status: query.status });
  if (query.investmentId) and.push({ investmentId: query.investmentId });
  if (query.investorId) and.push({ investorId: query.investorId });
  // Failed (an admin must retry or cancel it) or held (an admin must release or cancel it).
  if (query.needsAttention === "true") and.push({ status: { in: ["failed", "held"] } });
  return and.length ? { AND: and } : {};
}

export async function countWithdrawalsNeedingAttention(): Promise<number> {
  return prisma.withdrawal.count({ where: buildWithdrawalsWhere({ needsAttention: "true" }) });
}

export async function listWithdrawals(query: ListWithdrawalsQuery) {
  await settleRejectedWithdrawals();
  const where = buildWithdrawalsWhere(query);
  const [total, rows] = await Promise.all([
    prisma.withdrawal.count({ where }),
    prisma.withdrawal.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  const actors = await resolveActors(prisma, rows.flatMap((r) => [r.requestedBy, r.heldBy]));
  const manualViews = await manualViewsFor(rows.map((r) => r.paymentTransaction));
  return { withdrawals: rows.map((r) => view(r, actors, null, manualViews)), total, page: query.page, pageSize: query.pageSize };
}

export async function getWithdrawal(id: string) {
  await settleRejectedWithdrawals();
  const row = await prisma.withdrawal.findUnique({ where: { id }, include: INCLUDE });
  if (!row) throw new NotFoundError("Withdrawal");
  const actors = await resolveActors(prisma, [row.requestedBy, row.heldBy]);
  return { withdrawal: view(row, actors, await destinationNow(row), await manualViewsFor([row.paymentTransaction])) };
}
