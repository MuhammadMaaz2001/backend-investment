import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { PayoutBatch } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { AppError, ConflictError, NotFoundError } from "../errors/AppError";
import { PAYMENTS_ADMIN_ROLES, PAYOUT_APPROVER_ROLES, PLATFORM_CURRENCY } from "../config/constants";
import { postTransaction } from "../ledger/service";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { enqueueDispatch, notify } from "../notifications/service";
import { registerApprovalAction, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry, NULL_APPROVAL_SUBJECT } from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { approvalDeciderActor } from "../investments/events";
import { createOutboundPaymentInTx } from "../payments/outbound";
import { destinationMatches, type DestinationFingerprint } from "../payments/destinationCheck";
import { evaluateLineHold, INVESTOR_NOTIFIED_HOLD_REASONS } from "./holds";
import { cancelWaitingLinesInTx, settleRejectedBatches } from "./batchSettle";
import type { RaiseBatchInput } from "./adminSchema";

/**
 * A batch of payout lines: raised once, approved once. Raising freezes it (the lines in it are what the approver is
 * shown, with where each goes and when those details last changed); approving is the only moment money becomes
 * payable, and sends nothing itself: it queues one outbound transfer per line, which the sender picks up (and
 * re-checks) a few seconds later. See CLAUDE.md's payouts entry.
 *
 *   draft -> (raise) pending_approval -> (approve) approved | (reject) rejected | (withdraw) withdrawn
 */

type Tx = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);
const usd = (d: Prisma.Decimal) => `${PLATFORM_CURRENCY} ${d.toFixed(2)}`;

export async function lockBatch(tx: Tx, id: string): Promise<PayoutBatch> {
  await tx.$queryRaw`SELECT id FROM payout_batches WHERE id = ${id}::uuid FOR UPDATE`;
  const batch = await tx.payoutBatch.findUnique({ where: { id } });
  if (!batch) throw new NotFoundError("Payout batch");
  return batch;
}

/** Re-looks at every payable line of a draft just before it is raised, so the approver is shown today's destination. */
async function refreshDraftLines(tx: Tx, batchId: string): Promise<void> {
  const lines = await tx.payout.findMany({ where: { batchId, status: "scheduled" }, orderBy: { id: "asc" }, include: { distributions: { select: { capAmount: true } } } });
  for (const line of lines) {
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${line.investmentId}::uuid FOR UPDATE`;
    const cap = line.distributions.reduce((t, d) => t.plus(d.capAmount), ZERO);
    const verdict = await evaluateLineHold(tx, { investmentId: line.investmentId, grossAmount: line.grossAmount, capTotal: cap });
    const now = new Date();
    await tx.payout.update({
      where: { id: line.id },
      data: {
        approvedDestination: verdict.destination ? (verdict.destination as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
        ...(verdict.reason ? { status: "held", heldReason: verdict.reason, heldAt: now, heldNote: null, heldBy: null } : {}),
        updatedAt: now,
      },
    });
  }
}

export async function raiseBatch(actor: { id: string; roles: string[] }, batchId: string, input: RaiseBatchInput, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  await settleRejectedBatches();
  const { dto, notificationIds, afterCommit } = await prisma.$transaction(async (tx) => {
    const batch = await lockBatch(tx, batchId);
    if (batch.status !== "draft") throw new ConflictError(`Only a draft batch can be raised for approval (this one is ${batch.status.replace("_", " ")}).`);
    await refreshDraftLines(tx, batchId);

    const payable = await tx.payout.findMany({ where: { batchId, status: "scheduled" }, select: { id: true, netAmount: true } });
    if (payable.length === 0) throw new AppError(409, "BATCH_HAS_NO_PAYABLE_LINES", "There is nothing in this batch that can be paid: every line is held. Release or fix the held lines first.");
    const total = payable.reduce((t, l) => t.plus(l.netAmount), ZERO);

    // Moved to pending BEFORE raising, so the request's fingerprint sees the state it will be approved in, and linked
    // to the request before it exists: the super admin's direct path runs execute() inside this very call.
    const requestId = randomUUID();
    const now = new Date();
    await tx.payoutBatch.update({ where: { id: batchId }, data: { status: "pending_approval", approvalRequestId: requestId, raisedBy: actor.id, raisedAt: now, updatedAt: now } });
    await tx.payout.updateMany({ where: { batchId, status: "scheduled" }, data: { status: "pending_approval", updatedAt: now } });
    const raised = await raiseApprovalRequestInTx(
      tx,
      actor.id,
      actor.roles,
      {
        entityType: "payout_batch",
        action: "send",
        entityId: batchId,
        requestId,
        remarks: input.remarks,
        payload: { reference: batch.reference, lines: payable.length, total: total.toFixed(2), currency: PLATFORM_CURRENCY },
        requestedAmount: total.toFixed(2),
      },
      meta,
    );
    await auditLog(tx, { actor: actor.id, action: "payout_batch_raised", entity: "payout_batch", entityId: batchId, details: { requestId, reference: batch.reference, lines: payable.length, total: total.toFixed(2) }, ip: meta.ip ?? undefined });
    return raised;
  });
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  return { batchId, approvalRequest: { id: dto.id, status: dto.status, directBySuperAdmin: dto.directBySuperAdmin } };
}

// ---------------------------------------------------------------- the approval action

/** Everything the approver was shown, status aside: a hold the approver places must not make the request stale. A
 * line another batch picked up, or one whose credits changed, does. */
async function computeBatchFingerprint(tx: Tx, batchId: string): Promise<string> {
  const batch = await tx.payoutBatch.findUnique({ where: { id: batchId } });
  if (!batch) return "missing";
  const lines = await tx.payout.findMany({ where: { batchId }, orderBy: { id: "asc" }, include: { distributions: { select: { id: true, creditedAmount: true }, orderBy: { id: "asc" } } } });
  const canonical = JSON.stringify({
    asOf: batch.asOfDate.toISOString().slice(0, 10),
    minimum: batch.minimumPayout.toFixed(2),
    lines: lines.map((l) => ({
      id: l.id,
      investmentId: l.investmentId,
      cadenceEnd: l.cadenceEnd.toISOString().slice(0, 10),
      isFinal: l.isFinal,
      from: l.coveredFrom.toISOString().slice(0, 10),
      through: l.coveredThrough.toISOString().slice(0, 10),
      gross: l.grossAmount.toFixed(2),
      tax: l.taxWithheld.toFixed(2),
      net: l.netAmount.toFixed(2),
      destination: (l.approvedDestination as DestinationFingerprint | null)?.hash ?? null,
      distributions: l.distributions.map((d) => [d.id, d.creditedAmount.toFixed(2)]),
    })),
  });
  return `${batch.status}:${createHash("sha256").update(canonical).digest("hex")}`;
}

const dateText = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

async function executeBatch(tx: Tx, ctx: ApprovalExecutionContext) {
  const batch = await lockBatch(tx, ctx.entityId);
  if (batch.status !== "pending_approval" || batch.approvalRequestId !== ctx.requestId) {
    throw new ConflictError("This batch is no longer waiting for approval, so it cannot be approved.");
  }
  const decider = await approvalDeciderActor(tx, ctx.requestId);
  const ledgerActors = await approvalLedgerActors(tx, ctx.requestId);
  const lines = await tx.payout.findMany({ where: { batchId: batch.id, status: "pending_approval" }, orderBy: { id: "asc" }, include: { investment: { select: { internalRef: true, investorId: true } }, distributions: { select: { capAmount: true, creditedAmount: true } } } });

  const notificationIds: string[] = [];
  let approved = 0;
  let held = 0;
  const now = new Date();
  for (const line of lines) {
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${line.investmentId}::uuid FOR UPDATE`;

    // The credits it carries must still be what it was built from.
    const credited = line.distributions.reduce((t, d) => t.plus(d.creditedAmount), ZERO);
    if (!credited.equals(line.grossAmount)) throw new ConflictError(`Investment ${line.investment.internalRef}'s credits no longer match its payout line, so this batch cannot be approved. Rebuild it.`);

    const cap = line.distributions.reduce((t, d) => t.plus(d.capAmount), ZERO);
    const verdict = await evaluateLineHold(tx, { investmentId: line.investmentId, grossAmount: line.grossAmount, capTotal: cap });
    const seen = line.approvedDestination as DestinationFingerprint | null;
    const changed = verdict.account && seen && (!destinationMatches(seen.hash, verdict.account) || verdict.destination!.detailsChangedAt !== seen.detailsChangedAt);
    const reason = verdict.reason ?? (changed ? "bank_details_changed" : null);

    if (reason) {
      await tx.payout.update({ where: { id: line.id }, data: { status: "held", heldReason: reason, heldNote: null, heldBy: null, heldAt: now, updatedAt: now } });
      await auditLog(tx, { actor: decider.id ?? line.investmentId, action: "payout_line_held", entity: "payout", entityId: line.id, details: { batchId: batch.id, heldReason: reason, at: "approval" } });
      if (INVESTOR_NOTIFIED_HOLD_REASONS.includes(reason)) {
        const investor = await tx.investorProfile.findUniqueOrThrow({ where: { id: line.investment.investorId }, select: { userId: true } });
        notificationIds.push(...(await notify(tx, { type: "investor.payout_held", userId: investor.userId, payload: { investmentId: line.investmentId } })).notificationIds);
      }
      held += 1;
      continue;
    }

    // Made payable now: what has not already been moved from accrued to payable. Nothing is paid out yet.
    const delta = line.grossAmount.minus(line.payableAmount);
    if (delta.gt(0)) {
      await postTransaction(tx, {
        idempotencyKey: `payout_payable:${line.id}:${ctx.requestId}`,
        type: "profit_payable",
        ...ledgerActors,
        sourceType: "payout",
        sourceId: line.id,
        reference: line.investment.internalRef,
        remarks: `Profit of ${usd(delta)} for investment ${line.investment.internalRef} for ${dateText(line.coveredFrom)} to ${dateText(line.coveredThrough)} is now due to the investor: the batch of payouts it belongs to was approved.`,
        postings: [
          { ownerType: "investor", ownerId: line.investment.investorId, accountType: "profit_accrued", direction: "debit", amount: delta },
          { ownerType: "investor", ownerId: line.investment.investorId, accountType: "profit_payable", direction: "credit", amount: delta },
        ],
      });
    }
    const payment = await createOutboundPaymentInTx(tx, {
      amount: line.netAmount,
      currency: PLATFORM_CURRENCY,
      settlesType: "payout",
      settlesId: line.id,
      internalRef: line.investment.internalRef,
      destination: null, // decided, and the account re-checked, at the moment of sending (payouts/settlement.ts)
    });
    await tx.payout.update({ where: { id: line.id }, data: { status: "approved", payableAmount: line.grossAmount, paymentTransactionId: payment.id, updatedAt: now } });
    await auditLog(tx, { actor: decider.id ?? line.investmentId, action: "payout_line_approved", entity: "payout", entityId: line.id, details: { batchId: batch.id, requestId: ctx.requestId, net: line.netAmount.toFixed(2), paymentTransactionId: payment.id } });
    approved += 1;
  }

  await tx.payoutBatch.update({ where: { id: batch.id }, data: { status: "approved", decidedAt: now, updatedAt: now } });
  await auditLog(tx, { actor: decider.id ?? batch.raisedBy ?? batch.id, action: "payout_batch_approved", entity: "payout_batch", entityId: batch.id, details: { requestId: ctx.requestId, approved, held } });
  return { notificationIds };
}

async function resolveBatchSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const batches = await db.payoutBatch.findMany({ where: { id: { in: entries.map((e) => e.entityId) } } });
  const sums = await db.payout.groupBy({ by: ["batchId"], where: { batchId: { in: batches.map((b) => b.id) }, status: { not: "held" } }, _sum: { netAmount: true } });
  const totalOf = new Map(sums.map((s) => [s.batchId, s._sum.netAmount ?? ZERO]));
  const byId = new Map(batches.map((b) => [b.id, b]));
  const out = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const b = byId.get(entry.entityId);
    if (!b) continue;
    out.set(entry.key, { ...NULL_APPROVAL_SUBJECT, internalRef: b.reference, amount: (totalOf.get(b.id) ?? ZERO).toFixed(2), currency: PLATFORM_CURRENCY });
  }
  return out;
}

async function describeBatch(entityId: string) {
  const batch = await prisma.payoutBatch.findUnique({ where: { id: entityId } });
  if (!batch) return null;
  const grouped = await prisma.payout.groupBy({ by: ["status"], where: { batchId: batch.id }, _count: { _all: true }, _sum: { netAmount: true } });
  const count = (s: string) => grouped.find((g) => g.status === s)?._count._all ?? 0;
  return {
    batchReference: batch.reference,
    batchStatus: batch.status,
    asOfDate: batch.asOfDate.toISOString().slice(0, 10),
    lines: grouped.reduce((t, g) => t + g._count._all, 0),
    heldLines: count("held"),
    payableTotal: grouped.filter((g) => g.status !== "held" && g.status !== "cancelled").reduce((t, g) => t.plus(g._sum.netAmount ?? ZERO), ZERO).toFixed(2),
    currency: PLATFORM_CURRENCY,
  };
}

registerApprovalAction({
  entityType: "payout_batch",
  action: "send",
  movesMoney: true,
  summary: "Approves a batch of investor payouts: each line becomes due and is queued as its own bank transfer, sent in the background after the bank details are checked once more. A line whose bank details changed since the batch was raised is held, not sent.",
  raiserRoles: PAYMENTS_ADMIN_ROLES,
  approverRoles: PAYOUT_APPROVER_ROLES,
  computeFingerprint: computeBatchFingerprint,
  describe: (entityId) => describeBatch(entityId),
  resolveSubjects: resolveBatchSubjects,
  execute: executeBatch,
  // Withdrawing frees the credits its payable lines carried; its held lines stay held, and are built again later.
  onWithdrawn: async (tx, ctx) => {
    const batch = await lockBatch(tx, ctx.entityId);
    if (batch.status !== "pending_approval" || batch.approvalRequestId !== ctx.requestId) return;
    await tx.payoutBatch.update({ where: { id: batch.id }, data: { status: "withdrawn", decidedAt: new Date(), updatedAt: new Date() } });
    await cancelWaitingLinesInTx(tx, batch.id, ctx.withdrawnBy, "The batch was withdrawn.");
    await auditLog(tx, { actor: ctx.withdrawnBy, action: "payout_batch_withdrawn", entity: "payout_batch", entityId: batch.id, details: { requestId: ctx.requestId } });
  },
});

