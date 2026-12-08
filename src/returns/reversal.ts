import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { ProfitPeriod } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { AppError, ConflictError } from "../errors/AppError";
import { postTransaction } from "../ledger/service";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { enqueueDispatch } from "../notifications/service";
import { registerApprovalAction, type ApprovalExecutionContext } from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { approvalDeciderActor } from "../investments/events";
import { settleRejectedBatches } from "../payouts/batchSettle";
import { retractPerformanceForReversedPeriod } from "../packages/performance/retract";
import { isoDate, loadPeriodOrThrow, lockPeriod, periodView, settleRejectedPeriods } from "./periodCommon";
import { PERIOD_APPROVER_ROLES, PERIOD_RAISER_ROLES, describePeriod, resolvePeriodSubjects } from "./periods";
import type { ReversePeriodInput } from "./adminSchema";

// Reversing a published period that no payout has used yet. Approved like a publication (maker != checker, the
// super admin direct). Last in, first out: a period cannot be reversed while a later one of the same package is
// live, because each period's buffer and advance build on the one before. Every distribution's postings are
// mirrored exactly (same accounts and amounts, opposite sides), so the investor's balances, the per-investment
// running balances and the ledger all return to where they were, and the equality between them holds. The
// period becomes `reversed`; a corrected one is entered afresh. Anything a payout has used is not reversible
// here: it is corrected by a later period.

const fullDate = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

async function reversalProblems(db: Prisma.TransactionClient | typeof prisma, period: ProfitPeriod): Promise<string[]> {
  const problems: string[] = [];
  if (period.status !== "published") problems.push("Only a published period can be reversed.");
  else if (!period.accrualCompletedAt) problems.push("This period is still being applied to the investments. Try again once that has finished.");
  // "Used by a payout" = any of its distributions is carried by a payout line (from the moment a batch is built
  // until that batch is rejected or withdrawn, which clears the link).
  const used = await db.distribution.count({ where: { profitPeriodId: period.id, payoutId: { not: null } } });
  if (used > 0) problems.push("A payout has already used this period, so it can no longer be reversed. A correction has to be made in a later period.");
  const later = await db.profitPeriod.findFirst({
    where: { packageId: period.packageId, periodStart: { gt: period.periodStart }, status: { in: ["published", "pending_approval"] } },
    orderBy: { periodStart: "asc" },
  });
  if (later) problems.push(`A later period of this package (${fullDate(later.periodStart)} to ${fullDate(later.periodEnd)}) is already ${later.status === "published" ? "published" : "waiting for approval"}. Reverse or withdraw that one first: each period builds on the one before.`);
  return problems;
}

export async function raiseReversal(actor: { id: string; roles: string[] }, id: string, input: ReversePeriodInput, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  await settleRejectedPeriods(prisma);
  // A rejected payout batch still holds its credits until it is settled; settle it so it cannot block this.
  await settleRejectedBatches();
  const { dto, notificationIds, afterCommit } = await prisma.$transaction(async (tx) => {
    const period = await lockPeriod(tx, id);
    if (period.reversalApprovalRequestId) {
      const open = await tx.approvalRequest.findUnique({ where: { id: period.reversalApprovalRequestId }, select: { status: true } });
      if (open?.status === "pending") throw new ConflictError("A reversal of this period is already waiting for approval.");
    }
    const problems = await reversalProblems(tx, period);
    if (problems.length > 0) throw new AppError(409, "PERIOD_NOT_REVERSIBLE", problems[0], { problems });

    const requestId = randomUUID();
    await tx.profitPeriod.update({ where: { id }, data: { reversalApprovalRequestId: requestId, updatedAt: new Date() } });
    const credited = await tx.distribution.aggregate({ where: { profitPeriodId: id }, _sum: { creditedAmount: true } });
    const raised = await raiseApprovalRequestInTx(
      tx,
      actor.id,
      actor.roles,
      {
        entityType: "profit_period",
        action: "reverse",
        entityId: id,
        requestId,
        remarks: input.reason,
        payload: { reason: input.reason },
        requestedAmount: (credited._sum.creditedAmount ?? new Prisma.Decimal(0)).toFixed(2),
      },
      meta,
    );
    await auditLog(tx, {
      actor: actor.id,
      action: "profit_period_reversal_raised",
      entity: "profit_period",
      entityId: id,
      details: { requestId, reason: input.reason },
      ip: meta.ip ?? undefined,
    });
    return raised;
  });
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  return { period: await periodView(prisma, id), approvalRequest: { id: dto.id, status: dto.status, directBySuperAdmin: dto.directBySuperAdmin } };
}

async function computeReversalFingerprint(tx: Prisma.TransactionClient, periodId: string): Promise<string> {
  const period = await tx.profitPeriod.findUnique({ where: { id: periodId } });
  if (!period) return "missing";
  const sum = await tx.distribution.aggregate({ where: { profitPeriodId: periodId }, _sum: { creditedAmount: true }, _count: { _all: true } });
  return `${period.status}:${sum._count._all}:${(sum._sum.creditedAmount ?? new Prisma.Decimal(0)).toFixed(2)}`;
}

async function reversePeriod(tx: Prisma.TransactionClient, ctx: ApprovalExecutionContext) {
  const period = await lockPeriod(tx, ctx.entityId);
  if (period.reversalApprovalRequestId !== ctx.requestId) throw new ConflictError("This reversal is no longer the one waiting on the period, so it cannot be carried out.");
  const problems = await reversalProblems(tx, period);
  if (problems.length > 0) throw new ConflictError(problems[0]);

  const distributions = await tx.distribution.findMany({ where: { profitPeriodId: period.id, status: { not: "reversed" } }, orderBy: { investmentId: "asc" }, include: { investment: { select: { internalRef: true } } } });
  const now = new Date();
  const ledgerActors = await approvalLedgerActors(tx, ctx.requestId);
  for (const d of distributions) {
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${d.investmentId}::uuid FOR UPDATE`;
    let reversalId: string | null = null;
    if (d.ledgerTransactionId) {
      const original = await tx.ledgerPosting.findMany({ where: { transactionId: d.ledgerTransactionId }, include: { account: true }, orderBy: { createdAt: "asc" } });
      const posted = await postTransaction(tx, {
        idempotencyKey: `profit_accrual_reversal:${d.id}`,
        type: "profit_accrual_reversal",
        ...ledgerActors,
        sourceType: "distribution",
        sourceId: d.id,
        reference: d.investment.internalRef,
        remarks: `Reversal of the profit for investment ${d.investment.internalRef} for ${fullDate(period.periodStart)} to ${fullDate(period.periodEnd)}: every entry of the original is undone, so the investor's balances, the buffer and the advance are as they were before it.`,
        postings: original.map((p) => ({
          ownerType: p.account.ownerType,
          ownerId: p.account.ownerId,
          accountType: p.account.accountType,
          direction: p.direction === "debit" ? ("credit" as const) : ("debit" as const),
          amount: p.amount,
        })),
      });
      reversalId = posted.transaction.id;
    }
    await tx.distribution.update({ where: { id: d.id }, data: { status: "reversed", reversalLedgerTransactionId: reversalId, reversedAt: now } });
  }
  const decider = await approvalDeciderActor(tx, ctx.requestId);
  await tx.profitPeriod.update({ where: { id: period.id }, data: { status: "reversed", reversedAt: now, reversedBy: decider.id, updatedAt: now } });
  // A package's historical performance for any year this period overlapped no longer stands (packages/performance/retract.ts).
  await retractPerformanceForReversedPeriod(tx, period, decider.id);
  await auditLog(tx, {
    actor: decider.id ?? period.createdBy,
    action: "profit_period_reversed",
    entity: "profit_period",
    entityId: period.id,
    details: { requestId: ctx.requestId, distributions: distributions.length, periodStart: isoDate(period.periodStart), periodEnd: isoDate(period.periodEnd) },
  });
}

registerApprovalAction({
  entityType: "profit_period",
  action: "reverse",
  movesMoney: true,
  summary: "Reverses a published profit period no payout has used: every credit, buffer and advance it made is undone exactly. Last in, first out.",
  raiserRoles: PERIOD_RAISER_ROLES,
  approverRoles: PERIOD_APPROVER_ROLES,
  computeFingerprint: computeReversalFingerprint,
  describe: async (entityId, payload) => ({ ...(await describePeriod(entityId)), reason: (payload as { reason?: string } | null)?.reason ?? null }),
  resolveSubjects: resolvePeriodSubjects,
  execute: reversePeriod,
  onWithdrawn: async (tx, ctx) => {
    const period = await lockPeriod(tx, ctx.entityId);
    if (period.reversalApprovalRequestId === ctx.requestId) {
      await tx.profitPeriod.update({ where: { id: period.id }, data: { reversalApprovalRequestId: null, updatedAt: new Date() } });
      await auditLog(tx, { actor: ctx.withdrawnBy, action: "profit_period_reversal_withdrawn", entity: "profit_period", entityId: period.id, details: { requestId: ctx.requestId } });
    }
  },
});

export { loadPeriodOrThrow };
