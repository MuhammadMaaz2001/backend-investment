import { prisma } from "../lib/prisma";
import type { Prisma } from "../generated/prisma/client";
import { auditLog } from "../lib/auditLog";
import { SYSTEM_ACTOR_ID } from "../config/constants";

type Tx = Prisma.TransactionClient;

/**
 * Takes a batch's lines that were waiting for its decision out of play: they become `cancelled` and let go of the
 * credits they carried, so the next build can pay those credits afresh (and a profit period carrying them can be
 * reversed again). Held lines stay where they are: they were never part of the decision and are built again once
 * their reason clears. Returns how many lines were cancelled. Nothing was posted to the ledger for them: money is
 * made payable only when a batch is approved.
 */
export async function cancelWaitingLinesInTx(tx: Tx, batchId: string, actorId: string, why: string): Promise<number> {
  const lines = await tx.payout.findMany({ where: { batchId, status: "pending_approval" }, select: { id: true }, orderBy: { id: "asc" } });
  if (lines.length === 0) return 0;
  const ids = lines.map((l) => l.id);
  await tx.distribution.updateMany({ where: { payoutId: { in: ids } }, data: { payoutId: null } });
  await tx.payout.updateMany({ where: { id: { in: ids }, status: "pending_approval" }, data: { status: "cancelled", updatedAt: new Date() } });
  await auditLog(tx, { actor: actorId, action: "payout_lines_cancelled", entity: "payout_batch", entityId: batchId, details: { lines: ids.length, why } });
  return ids.length;
}

/**
 * The approvals framework has no hook for a rejection (as for refunds and periods), so a batch whose request was
 * rejected is settled lazily: here, before anything reads or builds batches. Idempotent and safe to run any time.
 */
export async function settleRejectedBatches(): Promise<void> {
  const rejected = await prisma.$queryRaw<{ id: string }[]>`
    SELECT b.id FROM payout_batches b
    WHERE b.status = 'pending_approval'
      AND EXISTS (SELECT 1 FROM approval_requests a WHERE a.id = b.approval_request_id AND a.status = 'rejected')`;
  for (const { id } of rejected) {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM payout_batches WHERE id = ${id}::uuid FOR UPDATE`;
      const batch = await tx.payoutBatch.findUniqueOrThrow({ where: { id } });
      if (batch.status !== "pending_approval") return;
      await tx.payoutBatch.update({ where: { id }, data: { status: "rejected", decidedAt: new Date(), updatedAt: new Date() } });
      await cancelWaitingLinesInTx(tx, id, SYSTEM_ACTOR_ID, "The batch was rejected.");
      await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "payout_batch_rejected", entity: "payout_batch", entityId: id, details: { requestId: batch.approvalRequestId } });
    });
  }
}
