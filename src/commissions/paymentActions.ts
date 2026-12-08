import { prisma } from "../lib/prisma";
import type { Prisma } from "../generated/prisma/client";
import { auditLog } from "../lib/auditLog";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors/AppError";
import { retryOutboundPayment } from "../payments/outbound";
import { adminEventActor } from "../investments/events";
import { revalidateAgentDestination } from "../agents/bank";
import { getCommissionSettings } from "./settings";
import { getOrCreateDraft, settleRejectedBatches } from "./batches";
import { needsManualRelease, RELEASE_ROLES } from "./holds";
import { lockPayment, setCommissionStatuses } from "./paymentState";
import { startOfUtcDay } from "./dates";
import type { HoldPaymentInput, NoteInput } from "./schema";

/**
 * What a person may do to one commission payment, each with a required note and an audit entry:
 *  - hold      stop a payment that has not been sent. Before approval it just leaves the batch's decision; once approved its queued transfer is
 *              cancelled, and only while nobody is sending it (otherwise 409: try again). Nothing moves in the ledger. While an agent has a
 *              payment held by a person, nothing else is built for them.
 *  - release   let a hold a person must lift go: the payment waits in the current draft batch, where the next approver sees it. Never into a batch
 *              that is waiting for its decision, and never beside another payment for the same agent. A payment the bank returned is released only
 *              after the agent's bank details pass a fresh check with the bank network now. Nothing is sent by releasing.
 *  - retry     send a failed payment's transfer again, to the account it was approved for (the check before sending still applies). Never automatic.
 *  - requeue   give up on a failed transfer: the payment goes back into the draft batch for a new approval.
 */

type Tx = Prisma.TransactionClient;
const meta = (ip?: string | null) => ({ ip: ip ?? undefined });

export async function holdPayment(actorId: string, id: string, input: HoldPaymentInput, ctx: { ip?: string | null } = {}) {
  await settleRejectedBatches();
  await prisma.$transaction(async (tx) => {
    const payment = await lockPayment(tx, id);
    if (!["scheduled", "pending_approval", "approved"].includes(payment.status)) {
      throw new ConflictError(payment.status === "held" ? "This payment is already held." : "Only a payment that has not been sent can be held.");
    }
    if (payment.status === "approved" && payment.paymentTransactionId) {
      // Its transfer is queued: take it out of the queue, but only if nobody is sending it this very moment.
      const cancelled = await tx.paymentTransaction.updateMany({
        where: { id: payment.paymentTransactionId, status: "pending", sendClaimedAt: null },
        data: { status: "cancelled", failureReason: "Held by an administrator before it was sent.", failedAt: new Date() },
      });
      if (cancelled.count === 0) throw new ConflictError("This payment is being sent right now, so it can't be held. Try again in a moment; if it was sent it can no longer be held.");
    }
    const now = new Date();
    // Its figures stay as they are (a held payment reserves no offset); they are worked out afresh when it is built into a batch again.
    await tx.commissionPayment.update({ where: { id }, data: { status: "held", heldReason: "admin_hold", heldAgentReason: input.agentReason, heldNote: input.note, heldBy: actorId, heldAt: now, paymentTransactionId: null, updatedAt: now } });
    await setCommissionStatuses(tx, id, { from: ["pending_approval", "approved"], to: "accrued", event: "batch_withdrawn", actor: adminEventActor(actorId), metadata: { why: "held by an administrator" } });
    await auditLog(tx, { actor: actorId, action: "commission_payment_held_by_admin", entity: "commission_payment", entityId: id, details: { note: input.note, agentReason: input.agentReason, from: payment.status, batchId: payment.batchId }, ...meta(ctx.ip) });
  });
}

/** Puts a payment into the current draft batch (the batch it is in must not be waiting for a decision, and the draft must hold no other payment for the agent). */
async function moveToDraftInTx(tx: Tx, paymentId: string, extra: Prisma.CommissionPaymentUncheckedUpdateInput) {
  const payment = await lockPayment(tx, paymentId);
  const settings = await getCommissionSettings(tx);
  const draft = await getOrCreateDraft(tx, { asOf: startOfUtcDay(new Date()), minimum: settings.minimumPayment, actorId: null });
  const clash = await tx.commissionPayment.findFirst({ where: { batchId: draft.id, agentId: payment.agentId, id: { not: payment.id }, status: { not: "cancelled" } }, select: { id: true } });
  if (clash) throw new ConflictError("The current draft batch already holds a payment for this agent. Raise and decide that batch first, then release this one.");
  const home = await tx.commissionBatch.findUnique({ where: { id: payment.batchId }, select: { status: true } });
  if (home?.status === "pending_approval") throw new ConflictError("This payment is in a batch that is waiting for approval. Release it once that batch has been decided.");
  await tx.commissionPayment.update({ where: { id: payment.id }, data: { batchId: draft.id, ...extra, updatedAt: new Date() } });
}

export async function releasePayment(actorId: string, actorRoles: string[], id: string, input: NoteInput, ctx: { ip?: string | null } = {}) {
  await settleRejectedBatches();
  // Said before anything is checked with the bank: someone who may not release this hold must not trigger a call out.
  const before = await prisma.commissionPayment.findUnique({ where: { id } });
  if (!before) throw new NotFoundError("Commission payment");
  if (before.status === "held" && needsManualRelease(before.heldReason) && !actorRoles.some((r) => RELEASE_ROLES.includes(r))) throw new ForbiddenError("You do not have permission to release this payment.");
  const revalidated = before.status === "held" && before.heldReason === "returned_by_bank" ? await revalidateAgentDestination(before.agentId) : null;

  await prisma.$transaction(async (tx) => {
    const payment = await lockPayment(tx, id);
    if (payment.status !== "held") throw new ConflictError("Only a held payment can be released.");
    if (!needsManualRelease(payment.heldReason)) throw new ConflictError("This hold clears by itself once its cause is put right (at the next commission run); it can't be released by hand.");
    if (payment.heldReason === "returned_by_bank" && !revalidated) throw new ConflictError("This payment's hold changed while it was being checked. Try again.");
    await moveToDraftInTx(tx, id, { status: "scheduled", heldReason: null, heldAgentReason: null, heldNote: null, heldBy: null, heldAt: null, paymentTransactionId: null });
    await auditLog(tx, {
      actor: actorId,
      action: "commission_payment_released",
      entity: "commission_payment",
      entityId: id,
      details: { note: input.note, wasHeldFor: payment.heldReason, heldBy: payment.heldBy, heldNote: payment.heldNote, bankDetailsRevalidated: revalidated },
      ...meta(ctx.ip),
    });
  });
}

export async function retryPayment(actorId: string, id: string, ctx: { ip?: string | null } = {}) {
  const payment = await prisma.commissionPayment.findUnique({ where: { id } });
  if (!payment) throw new NotFoundError("Commission payment");
  if (payment.status !== "failed" || !payment.paymentTransactionId) throw new ConflictError("Only a payment whose transfer failed can be retried.");
  await prisma.$transaction(async (tx) => {
    const moved = await tx.commissionPayment.updateMany({ where: { id, status: "failed" }, data: { status: "approved", updatedAt: new Date() } });
    if (moved.count === 0) throw new ConflictError("Only a payment whose transfer failed can be retried.");
    await auditLog(tx, { actor: actorId, action: "commission_payment_retried", entity: "commission_payment", entityId: id, details: { paymentTransactionId: payment.paymentTransactionId }, ...meta(ctx.ip) });
  });
  try {
    await retryOutboundPayment(payment.paymentTransactionId);
  } catch (err) {
    // The transfer was not in a state to retry after all: put the payment back as it was.
    await prisma.commissionPayment.updateMany({ where: { id, status: "approved" }, data: { status: "failed", updatedAt: new Date() } });
    throw err;
  }
}

export async function requeuePayment(actorId: string, id: string, input: NoteInput, ctx: { ip?: string | null } = {}) {
  await prisma.$transaction(async (tx) => {
    const payment = await lockPayment(tx, id);
    const transfer = payment.paymentTransactionId ? await tx.paymentTransaction.findUnique({ where: { id: payment.paymentTransactionId } }) : null;
    // Both must be failed: a transfer still pending (being retried) or submitted (the bank has it) is never abandoned from here.
    if (payment.status !== "failed" || !transfer || transfer.status !== "failed") throw new ConflictError("Only a payment whose transfer failed can be sent back to wait for the next batch.");
    await moveToDraftInTx(tx, id, { status: "scheduled", paymentTransactionId: null });
    await setCommissionStatuses(tx, id, { from: ["approved"], to: "accrued", event: "batch_withdrawn", actor: adminEventActor(actorId), metadata: { why: "sent back after a failed transfer" } });
    await auditLog(tx, { actor: actorId, action: "commission_payment_requeued", entity: "commission_payment", entityId: id, details: { note: input.note, paymentTransactionId: transfer.id }, ...meta(ctx.ip) });
  });
}
