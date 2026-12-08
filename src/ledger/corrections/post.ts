import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { auditLog } from "../../lib/auditLog";
import { LEDGER_CORRECTION_APPROVER_ROLES, LEDGER_CORRECTION_RAISER_ROLES, PLATFORM_CURRENCY } from "../../config/constants";
import { ConflictError } from "../../errors/AppError";
import { registerApprovalAction, NULL_APPROVAL_SUBJECT, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry } from "../../approvals/registry";
import { approvalDeciderActor } from "../../investments/events";
import { readAumDifference } from "../../dashboard/aum";
import { resolveActors, actorOf } from "../../lib/actors";
import { postTransaction } from "../service";
import { assessCorrection, viewCorrection } from "./assess";
import { inputOfCorrection, reviewOf } from "./present";
import { BRAND } from "../../config/brand";

/**
 * Posting a manual ledger correction (`ledger_adjustment:post`, maker-checker; the super admin may act alone, with the step-up code, which makes it a
 * money action). Raising writes the correction row and its audit entry first (service.ts); the approval's `execute()` is the ONLY thing that posts,
 * in the same transaction as the decision:
 *
 *   - under the correction's row lock, it is still the pending correction this request was raised for;
 *   - both account rows are locked (in id order), the checks run again on the books as they are now (an account that would be overdrawn, or an
 *     identity that would move, is refused with 409 and the approval rolls back), and ONE balanced `ledger_correction` transaction is posted: key
 *     `ledger_correction:<id>`, source manual, dated now (the approval day, never earlier), maker the requester, checker whoever decided;
 *   - the reconciliation difference is read again after posting, in the same transaction, and must equal what it was before.
 *
 * A rejection settles lazily (service.ts), a withdrawal runs the hook below. Nothing else ever changes a correction.
 */

type Tx = Prisma.TransactionClient;

/** Locks the ledger rows of both accounts that exist, in id order, so two corrections (or a correction and anything else) cannot overdraw one together. */
async function lockAccounts(tx: Tx, correction: Prisma.LedgerCorrectionGetPayload<object>) {
  await tx.$queryRaw`
    SELECT id FROM ledger_accounts
    WHERE currency = ${PLATFORM_CURRENCY}
      AND (
        (owner_type = ${correction.debitOwnerType}::"LedgerOwnerType" AND owner_id = ${correction.debitOwnerId}::uuid AND account_type = ${correction.debitAccountType}::"LedgerAccountType")
        OR (owner_type = ${correction.creditOwnerType}::"LedgerOwnerType" AND owner_id = ${correction.creditOwnerId}::uuid AND account_type = ${correction.creditAccountType}::"LedgerAccountType")
      )
    ORDER BY id FOR UPDATE`;
}

async function executeCorrection(tx: Tx, ctx: ApprovalExecutionContext) {
  await tx.$queryRaw`SELECT id FROM ledger_corrections WHERE id = ${ctx.entityId}::uuid FOR UPDATE`;
  const correction = await tx.ledgerCorrection.findUnique({ where: { id: ctx.entityId } });
  if (!correction || correction.status !== "pending_approval" || correction.approvalRequestId !== ctx.requestId) {
    throw new ConflictError("This correction is no longer waiting for approval.");
  }

  await lockAccounts(tx, correction);
  const input = inputOfCorrection(correction);
  const assessment = await assessCorrection(tx, input, "approve");

  const decider = await approvalDeciderActor(tx, ctx.requestId);
  const now = new Date();
  const posted = await postTransaction(tx, {
    idempotencyKey: `ledger_correction:${correction.id}`,
    type: "ledger_correction",
    sourceType: "manual",
    sourceId: correction.id,
    reference: correction.reference,
    remarks: `Manual ledger correction ${correction.reference}`,
    maker: correction.requestedBy,
    checker: decider.id ?? undefined,
    postings: [
      { ownerType: correction.debitOwnerType, ownerId: correction.debitOwnerId, accountType: correction.debitAccountType, direction: "debit", amount: correction.amount },
      { ownerType: correction.creditOwnerType, ownerId: correction.creditOwnerId, accountType: correction.creditAccountType, direction: "credit", amount: correction.amount },
    ],
  });

  const differenceAfter = await readAumDifference(tx);
  if (!differenceAfter.equals(assessment.aum.differenceNow)) {
    throw new ConflictError("Posting this correction would change the assets under management reconciliation difference, so it was not posted.");
  }

  await tx.ledgerCorrection.update({ where: { id: correction.id }, data: { status: "posted", ledgerTransactionId: posted.transaction.id, decidedAt: now, postedAt: now } });
  await auditLog(tx, {
    actor: decider.id ?? correction.requestedBy,
    action: "ledger_correction_posted",
    entity: "ledger_correction",
    entityId: correction.id,
    details: {
      requestId: ctx.requestId,
      reference: correction.reference,
      amount: correction.amount.toFixed(2),
      debit: { ownerType: correction.debitOwnerType, ownerId: correction.debitOwnerId, accountType: correction.debitAccountType },
      credit: { ownerType: correction.creditOwnerType, ownerId: correction.creditOwnerId, accountType: correction.creditAccountType },
      ledgerTransactionId: posted.transaction.id,
    },
  });
  return { notificationIds: [] as string[] };
}

async function resolveCorrectionSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const rows = await db.ledgerCorrection.findMany({ where: { id: { in: entries.map((e) => e.entityId) } }, select: { id: true, reference: true, amount: true } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const row = byId.get(entry.entityId);
    if (row) out.set(entry.key, { ...NULL_APPROVAL_SUBJECT, internalRef: row.reference, amount: row.amount.toFixed(2), currency: PLATFORM_CURRENCY });
  }
  return out;
}

/** Each leg in words with its owner, for a correction that is no longer waiting. */
async function legsWithoutBalances(row: Prisma.LedgerCorrectionGetPayload<object>) {
  const view = await viewCorrection(prisma, inputOfCorrection(row));
  const bare = (v: typeof view.debit) => ({ side: v.side, ownerType: v.ownerType, ownerId: v.ownerId, ownerName: v.ownerName, accountType: v.accountType, accountName: v.accountName, words: v.words, balanceNow: null, balanceAfter: null });
  return { debit: bare(view.debit), credit: bare(view.credit) };
}

/** The review data an approver reads in the Approval Center (everything about a correction that the approver needs, nothing about where the file is stored). */
async function describeCorrection(entityId: string) {
  const row = await prisma.ledgerCorrection.findUnique({ where: { id: entityId } });
  if (!row) return null;
  const actors = await resolveActors(prisma, [row.requestedBy]);
  const waiting = row.status === "pending_approval";
  // Balances now and after mean something only while it is waiting; once decided the ledger has moved on (or never moved), so they are not shown.
  const review = waiting ? await reviewOf(prisma, row) : null;
  const legs = review ? { debit: review.debit, credit: review.credit } : await legsWithoutBalances(row);
  return {
    reference: row.reference,
    correctionStatus: row.status,
    amount: row.amount.toFixed(2),
    currency: PLATFORM_CURRENCY,
    debit: legs.debit,
    credit: legs.credit,
    // Every correction leaves the reconciliation difference exactly where it was (refused otherwise), so the effect is always nil.
    aumEffect: "0.00",
    aum: review?.aum ?? null,
    problem: review?.problem ?? null,
    reason: row.reason,
    relatesTo: row.relatesTo ? row.relatesTo.toISOString().slice(0, 10) : null,
    document: {
      fileName: row.documentName,
      contentType: row.documentType,
      sizeBytes: row.documentSize,
      // The route that opens it (a link that lasts a minute; every open is audited). Never a storage key.
      openPath: `/admin/ledger/corrections/${row.id}/document`,
    },
    madeBy: actorOf(row.requestedBy, actors),
    raisedAt: row.createdAt.toISOString(),
  };
}

registerApprovalAction({
  entityType: "ledger_adjustment",
  action: "post",
  movesMoney: true,
  summary: `Posts one balanced correction between ${BRAND.company}'s share and a category's capital allocation, dated the day it is approved. It sends no money and touches no investor's account.`,
  raiserRoles: LEDGER_CORRECTION_RAISER_ROLES,
  approverRoles: LEDGER_CORRECTION_APPROVER_ROLES,
  computeFingerprint: async (tx, entityId) => {
    const row = await tx.ledgerCorrection.findUnique({ where: { id: entityId }, select: { status: true, amount: true, debitOwnerId: true, creditOwnerId: true } });
    return row ? `${row.status}:${row.amount.toFixed(2)}:${row.debitOwnerId}:${row.creditOwnerId}` : "missing";
  },
  describe: (entityId) => describeCorrection(entityId),
  resolveSubjects: resolveCorrectionSubjects,
  execute: executeCorrection,
  onWithdrawn: async (tx, ctx) => {
    const moved = await tx.ledgerCorrection.updateMany({ where: { id: ctx.entityId, status: "pending_approval", approvalRequestId: ctx.requestId }, data: { status: "withdrawn", decidedAt: new Date() } });
    if (moved.count > 0) await auditLog(tx, { actor: ctx.withdrawnBy, action: "ledger_correction_withdrawn", entity: "ledger_correction", entityId: ctx.entityId, details: { requestId: ctx.requestId } });
  },
});
