import { prisma } from "../lib/prisma";
import type { Prisma, Payout } from "../generated/prisma/client";
import { auditLog } from "../lib/auditLog";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors/AppError";
import { revalidateInvestmentDestination } from "../payments/revalidateDestination";
import { releaseRolesFor } from "./holds";
import { retryOutboundPayment } from "../payments/outbound";
import { getLine } from "./reads";
import { needsManualRelease } from "./reads";
import { settleRejectedBatches } from "./batchSettle";
import type { HoldLineInput, NoteInput } from "./adminSchema";

/**
 * What a person may do to one payout line, each with a required note and an audit entry:
 *  - hold      stop a line that has not been sent. Before approval it just leaves the batch's decision; once approved
 *              its queued transfer is cancelled, and only while nobody is sending it (otherwise 409: try again).
 *              Placed by the payments roles and by the compliance admin. A compliance admin's hold is a
 *              `compliance_hold`, anyone else's an `admin_hold`; the line records who placed it and the note.
 *              Nothing moves in the ledger.
 *  - release   let a hold a person must lift go: the line waits, unattached, for the next batch, whose approver sees it
 *              and where it would go. Never into a batch that is waiting for its decision. Nothing is sent by releasing.
 *              WHO may release depends on the hold (holds.ts's releaseRolesFor): a compliance hold only a compliance
 *              admin or the super admin; an admin's hold, and a payout the bank returned, the payments roles or the
 *              super admin - and a returned payout only after the investor's bank details pass a fresh check with
 *              the bank network now. Every release is audited with who placed the hold, the note, and that check.
 *  - retry     send a failed line's transfer again, to the account it was approved for (the check before sending
 *              still applies). Never automatic.
 *  - requeue   give up on a failed transfer: the line goes back to wait for the next batch (a new approval).
 */

type Tx = Prisma.TransactionClient;
const meta = (ip?: string | null) => ({ ip: ip ?? undefined });

async function lockLine(tx: Tx, id: string): Promise<Payout> {
  await tx.$queryRaw`SELECT id FROM payouts WHERE id = ${id}::uuid FOR UPDATE`;
  const line = await tx.payout.findUnique({ where: { id } });
  if (!line) throw new NotFoundError("Payout");
  return line;
}

export async function holdLine(actorId: string, actorRoles: string[], id: string, input: HoldLineInput, ctx: { ip?: string | null } = {}) {
  // A compliance admin's hold is a compliance hold, which a finance admin cannot undo.
  const reason = actorRoles.includes("compliance_admin") ? "compliance_hold" : "admin_hold";
  await settleRejectedBatches();
  await prisma.$transaction(async (tx) => {
    const line = await lockLine(tx, id);
    if (!["scheduled", "pending_approval", "approved"].includes(line.status)) {
      throw new ConflictError(line.status === "held" ? "This payout is already held." : "Only a payout that has not been sent can be held.");
    }
    if (line.status === "approved" && line.paymentTransactionId) {
      // Its transfer is queued: take it out of the queue, but only if nobody is sending it this very moment.
      const cancelled = await tx.paymentTransaction.updateMany({
        where: { id: line.paymentTransactionId, status: "pending", sendClaimedAt: null },
        data: { status: "cancelled", failureReason: "Held by an administrator before it was sent.", failedAt: new Date() },
      });
      if (cancelled.count === 0) throw new ConflictError("This payout is being sent right now, so it can't be held. Try again in a moment; if it was sent it can no longer be held.");
    }
    const now = new Date();
    await tx.payout.update({ where: { id }, data: { status: "held", heldReason: reason, heldNote: input.note, heldInvestorReason: input.investorReason, heldBy: actorId, heldAt: now, updatedAt: now } });
    await auditLog(tx, { actor: actorId, action: "payout_line_held_by_admin", entity: "payout", entityId: id, details: { note: input.note, investorReason: input.investorReason, from: line.status, batchId: line.batchId, reason }, ...meta(ctx.ip) });
  });
  return getLine(id);
}

function assertMayRelease(reason: string | null, actorRoles: string[]) {
  const allowed = releaseRolesFor(reason as never);
  if (allowed.length > 0 && !actorRoles.some((r) => allowed.includes(r))) {
    throw new ForbiddenError(
      reason === "compliance_hold"
        ? "Only a compliance administrator, an administrator or the super administrator can release a payout that a compliance administrator held."
        : "You do not have permission to release this payout.",
    );
  }
}

export async function releaseLine(actorId: string, actorRoles: string[], id: string, input: NoteInput, ctx: { ip?: string | null } = {}) {
  await settleRejectedBatches();
  // Said before anything is checked with the bank: someone who may not release this hold must not trigger a call out.
  const before = await prisma.payout.findUnique({ where: { id } });
  if (!before) throw new NotFoundError("Payout");
  if (before.status === "held" && needsManualRelease(before.heldReason)) assertMayRelease(before.heldReason, actorRoles);
  const revalidated = before.status === "held" && before.heldReason === "returned_by_bank" ? await revalidateInvestmentDestination(before.investmentId, "payout") : null;

  await prisma.$transaction(async (tx) => {
    const line = await lockLine(tx, id);
    if (line.status !== "held") throw new ConflictError("Only a held payout can be released.");
    if (!needsManualRelease(line.heldReason)) throw new ConflictError("This hold clears by itself once its cause is put right (at the next payout run); it can't be released by hand.");
    assertMayRelease(line.heldReason, actorRoles);
    // The hold changed kind while the bank was being asked: start again rather than release it unchecked.
    if (line.heldReason === "returned_by_bank" && !revalidated) throw new ConflictError("This payout's hold changed while it was being checked. Try again.");
    if (line.batchId) {
      const home = await tx.payoutBatch.findUnique({ where: { id: line.batchId }, select: { status: true } });
      if (home?.status === "pending_approval") throw new ConflictError("This payout is in a batch that is waiting for approval. Release it once that batch has been decided.");
    }
    const now = new Date();
    await tx.payout.update({
      where: { id },
      data: { status: "scheduled", batchId: null, heldReason: null, heldNote: null, heldInvestorReason: null, heldBy: null, heldAt: null, paymentTransactionId: null, updatedAt: now },
    });
    await auditLog(tx, { actor: actorId, action: "payout_line_released", entity: "payout", entityId: id, details: { note: input.note, wasHeldFor: line.heldReason, heldBy: line.heldBy, heldNote: line.heldNote, heldAt: line.heldAt ? line.heldAt.toISOString() : null, bankDetailsRevalidated: revalidated }, ...meta(ctx.ip) });
  });
  return getLine(id);
}

export async function retryLine(actorId: string, id: string, ctx: { ip?: string | null } = {}) {
  const line = await prisma.payout.findUnique({ where: { id } });
  if (!line) throw new NotFoundError("Payout");
  if (line.status !== "failed" || !line.paymentTransactionId) throw new ConflictError("Only a payout whose transfer failed can be retried.");

  await prisma.$transaction(async (tx) => {
    const moved = await tx.payout.updateMany({ where: { id, status: "failed" }, data: { status: "approved", updatedAt: new Date() } });
    if (moved.count === 0) throw new ConflictError("Only a payout whose transfer failed can be retried.");
    await auditLog(tx, { actor: actorId, action: "payout_retried", entity: "payout", entityId: id, details: { paymentTransactionId: line.paymentTransactionId }, ...meta(ctx.ip) });
  });
  try {
    await retryOutboundPayment(line.paymentTransactionId);
  } catch (err) {
    // The payment was not in a state to retry after all: put the line back as it was.
    await prisma.payout.updateMany({ where: { id, status: "approved" }, data: { status: "failed", updatedAt: new Date() } });
    throw err;
  }
  return getLine(id);
}

export async function requeueLine(actorId: string, id: string, input: NoteInput, ctx: { ip?: string | null } = {}) {
  await prisma.$transaction(async (tx) => {
    const line = await lockLine(tx, id);
    const payment = line.paymentTransactionId ? await tx.paymentTransaction.findUnique({ where: { id: line.paymentTransactionId } }) : null;
    // Both must be failed: a payment still pending (being retried) or submitted (the bank has it) is never abandoned from here.
    if (line.status !== "failed" || !payment || payment.status !== "failed") throw new ConflictError("Only a payout whose transfer failed can be sent back to wait for the next batch.");
    const now = new Date();
    await tx.payout.update({ where: { id }, data: { status: "scheduled", batchId: null, paymentTransactionId: null, updatedAt: now } });
    await auditLog(tx, { actor: actorId, action: "payout_line_requeued", entity: "payout", entityId: id, details: { note: input.note, paymentTransactionId: payment.id }, ...meta(ctx.ip) });
  });
  return getLine(id);
}
