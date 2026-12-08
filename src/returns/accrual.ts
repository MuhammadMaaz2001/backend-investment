import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { Distribution, ProfitPeriod } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { postTransaction } from "../ledger/service";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { SYSTEM_ACTOR_ID } from "../config/constants";
import { calculateReturns, daysActive, daysInPeriod } from "./calc";
import { buildAccrualPostings } from "./postings";
import { balancesBefore, loadScope } from "./preview";
import { BRAND } from "../config/brand";

// The accrual job's core: for a PUBLISHED period, one distribution per investment in scope, each posted
// through ledger.service as one balanced `profit_accrual` transaction. Idempotent three ways - the unique
// (period, investment) row, the ledger transaction's idempotency key, and the existence check made under the
// investment's own row lock - so a re-run, a retry or two runners at once can never accrue anything twice.
//
// One database transaction per investment (not one for the whole period, which could be thousands of rows):
// a failure part-way leaves what was done, correctly done, and the next run carries on. The period is
// marked complete (`accrual_completed_at`) only when the investments in scope and the distributions written
// are the same set. Locks, always in this order: the period row (only briefly, at the end), then ONE
// investment row at a time, then the ledger accounts in postings.ts's fixed order.

export type AccrualOutcome = "accrued" | "already_done" | "not_published" | "waiting_for_earlier_period";

const dateText = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function sentenceFor(r: ReturnType<typeof calculateReturns>): string {
  switch (r.outcome) {
    case "above_cap":
      return `The investor's share was above the top of their range, so the top of the range was credited; the excess repaid ${BRAND.company}'s earlier advance first and the rest was kept in the buffer.`;
    case "in_range":
      return "The investor's share was within their range and was credited as it was.";
    case "below_floor":
      return `The investor's share was below the bottom of their range, so the bottom of the range was credited; the difference came from the buffer first and then from a ${BRAND.companyWord} advance.`;
    case "loss":
      return `The period made a loss, so the bottom of the investor's range was credited; the floor and the loss came from the buffer first and then from a ${BRAND.companyWord} advance.`;
  }
}

/** Accrues one investment for one period, in its own transaction. Skips (never errors) one already done. */
export async function accrueInvestment(period: ProfitPeriod, investmentId: string): Promise<"created" | "skipped" | "out_of_scope"> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;
    const existing = await tx.distribution.findUnique({ where: { profitPeriodId_investmentId: { profitPeriodId: period.id, investmentId } } });
    if (existing) return "skipped";

    const inv = await tx.investment.findUniqueOrThrow({ where: { id: investmentId }, include: { allocations: true } });
    const days =
      inv.packageId === period.packageId && (inv.status === "active" || inv.status === "matured") && inv.startDate && inv.maturityDate
        ? daysActive(period.periodStart, period.periodEnd, inv.startDate, inv.maturityDate)
        : 0;
    if (days === 0) return "out_of_scope";
    if (inv.roiMinAnnual === null || inv.roiMaxAnnual === null) {
      throw new Error(`Investment ${inv.internalRef} has no ROI range on record, so it cannot be accrued.`);
    }
    if (inv.allocations.length === 0) throw new Error(`Investment ${inv.internalRef} has no category allocation snapshot, so its pool movement cannot be split.`);

    const balances = (await balancesBefore(tx, [investmentId], period.periodStart)).get(investmentId) ?? { buffer: new Prisma.Decimal(0), advance: new Prisma.Decimal(0) };
    const result = calculateReturns({
      principal: inv.principal,
      rateAnnualPct: period.rateAnnual,
      investorSharePct: period.investorSharePct,
      roiMinAnnualPct: inv.roiMinAnnual,
      roiMaxAnnualPct: inv.roiMaxAnnual,
      daysActive: days,
      bufferBefore: balances.buffer,
      advanceBefore: balances.advance,
    });

    const distributionId = randomUUID();
    const postings = buildAccrualPostings(result, inv.investorId, inv.allocations.map((a) => ({ categoryId: a.categoryId, weight: a.weight })));
    const posted =
      postings.length > 0
        ? await postTransaction(tx, {
            idempotencyKey: `profit_accrual:${period.id}:${investmentId}`,
            type: "profit_accrual",
            // The job posts it, but the people who raised and approved the period's publication are the ones behind the profit.
            ...(period.approvalRequestId ? await approvalLedgerActors(tx, period.approvalRequestId) : {}),
            sourceType: "distribution",
            sourceId: distributionId,
            reference: inv.internalRef,
            remarks: `Profit for investment ${inv.internalRef} for ${dateText(period.periodStart)} to ${dateText(period.periodEnd)} (${days} of ${daysInPeriod(period.periodStart, period.periodEnd)} days). ${sentenceFor(result)}`,
            postings,
          })
        : null;

    await tx.distribution.create({
      data: {
        id: distributionId,
        investmentId,
        profitPeriodId: period.id,
        daysInPeriod: daysInPeriod(period.periodStart, period.periodEnd),
        daysActive: days,
        capitalBase: inv.principal,
        rateAnnual: period.rateAnnual,
        investorSharePct: period.investorSharePct,
        roiMinAnnual: inv.roiMinAnnual,
        roiMaxAnnual: inv.roiMaxAnnual,
        grossAmount: result.grossAmount,
        actualInvestorShare: result.actualInvestorShare,
        bricketxShare: result.bricketxShare,
        floorAmount: result.floorAmount,
        capAmount: result.capAmount,
        creditedAmount: result.creditedAmount,
        outcome: result.outcome,
        floorTopupAmount: result.floorTopupAmount,
        lossCoveredAmount: result.lossCoveredAmount,
        bufferAdded: result.bufferAdded,
        bufferUsed: result.bufferUsed,
        advanceAdded: result.advanceAdded,
        advanceFloorPart: result.advanceFloorPart,
        advanceLossPart: result.advanceLossPart,
        advanceRepaid: result.advanceRepaid,
        bufferBefore: result.bufferBefore,
        bufferAfter: result.bufferAfter,
        advanceBefore: result.advanceBefore,
        advanceAfter: result.advanceAfter,
        status: "accrued",
        ledgerTransactionId: posted?.transaction.id ?? null,
        createdAt: new Date(),
      },
    });
    return "created";
  });
}

/**
 * Accrues every investment of a published period and marks the period complete. Safe to call any number of
 * times, by any number of runners. An earlier period of the package that is not yet fully accrued makes this
 * wait (returns `waiting_for_earlier_period`): buffer and advance depend on the order of periods.
 */
export async function accruePeriod(periodId: string): Promise<AccrualOutcome> {
  const period = await prisma.profitPeriod.findUnique({ where: { id: periodId } });
  if (!period || period.status !== "published") return "not_published";
  if (period.accrualCompletedAt) return "already_done";

  const earlierIncomplete = await prisma.profitPeriod.count({
    where: { packageId: period.packageId, periodEnd: { lt: period.periodStart }, status: "published", accrualCompletedAt: null },
  });
  if (earlierIncomplete > 0) return "waiting_for_earlier_period";

  const scope = await loadScope(prisma, period);
  for (const { inv } of scope) await accrueInvestment(period, inv.id);

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM profit_periods WHERE id = ${periodId}::uuid FOR UPDATE`;
    const fresh = await tx.profitPeriod.findUniqueOrThrow({ where: { id: periodId } });
    if (fresh.status !== "published" || fresh.accrualCompletedAt) return;
    const expected = (await loadScope(tx, fresh)).map((s) => s.inv.id);
    const written = new Set((await tx.distribution.findMany({ where: { profitPeriodId: periodId }, select: { investmentId: true } })).map((d) => d.investmentId));
    const missing = expected.filter((id) => !written.has(id));
    if (missing.length > 0) throw new Error(`Accrual of the period is incomplete: ${missing.length} investment(s) in scope have no distribution yet.`);
    const now = new Date();
    await tx.profitPeriod.update({ where: { id: periodId }, data: { accrualCompletedAt: now, updatedAt: now } });
    await auditLog(tx, {
      actor: SYSTEM_ACTOR_ID,
      action: "profit_period_accrued",
      entity: "profit_period",
      entityId: periodId,
      details: { distributions: written.size },
    });
  });
  return "accrued";
}

/** Published periods whose accrual has not finished, oldest first: what the sweeper hands back to the job. */
export async function findPeriodsAwaitingAccrual(olderThanMs = 0): Promise<ProfitPeriod[]> {
  return prisma.profitPeriod.findMany({
    where: { status: "published", accrualCompletedAt: null, publishedAt: { lte: new Date(Date.now() - olderThanMs) } },
    orderBy: { publishedAt: "asc" },
  });
}

export type { Distribution };
