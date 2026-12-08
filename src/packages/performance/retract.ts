import type { Prisma, ProfitPeriod } from "../../generated/prisma/client";
import { auditLog } from "../../lib/auditLog";
import { SYSTEM_ACTOR_ID } from "../../config/constants";
import { cancelPendingRequestsInTx } from "../../approvals/service";

/**
 * Called by a profit period's reversal (returns/reversal.ts), in the reversal's own transaction: every figure of that package whose year overlaps
 * the reversed period stops being shown. A published one is `retracted` (kept, naming the period); one waiting for approval has its request
 * withdrawn by the system and becomes `withdrawn`. The year can be raised again once its periods are published afresh. Takes the package's
 * performance lock, so an approval running at the same moment either finishes first (and is retracted here) or works the year out after the
 * reversal (and is refused).
 */
export async function retractPerformanceForReversedPeriod(tx: Prisma.TransactionClient, period: Pick<ProfitPeriod, "id" | "packageId" | "periodStart" | "periodEnd">, actorId: string | null): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`package_performance:${period.packageId}`}))`;
  const rows = await tx.packagePerformanceYear.findMany({
    where: { packageId: period.packageId, status: { in: ["pending_approval", "published"] }, fromDate: { lte: period.periodEnd }, toDate: { gte: period.periodStart } },
    select: { id: true, status: true, year: true, approvalRequestId: true },
  });
  const now = new Date();
  const actor = actorId ?? SYSTEM_ACTOR_ID;
  for (const row of rows) {
    if (row.status === "published") {
      await tx.packagePerformanceYear.update({ where: { id: row.id }, data: { status: "retracted", retractedAt: now, retractedByPeriodId: period.id } });
      await auditLog(tx, { actor, action: "package_performance_retracted", entity: "package_performance", entityId: row.id, details: { year: row.year, profitPeriodId: period.id } });
    } else {
      await cancelPendingRequestsInTx(tx, { entityType: "package_performance", action: "publish", entityId: row.id }, "A profit period in this year was reversed, so the figure no longer stands.");
      await tx.packagePerformanceYear.update({ where: { id: row.id }, data: { status: "withdrawn", decidedAt: now } });
      await auditLog(tx, { actor, action: "package_performance_withdrawn", entity: "package_performance", entityId: row.id, details: { requestId: row.approvalRequestId, year: row.year, profitPeriodId: period.id, bySystem: true } });
    }
  }
}
