import { Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { auditLog } from "../../lib/auditLog";
import { actorOf, resolveActors } from "../../lib/actors";
import { AppError, ConflictError } from "../../errors/AppError";
import { PACKAGE_PERFORMANCE_APPROVER_ROLES, PACKAGE_PERFORMANCE_RAISER_ROLES } from "../../config/constants";
import { registerApprovalAction, NULL_APPROVAL_SUBJECT, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry } from "../../approvals/registry";
import { approvalDeciderActor } from "../../investments/events";
import { isoDay } from "../../payouts/cadence";
import { assessYear, yearLabel } from "./calc";
import { getPerformanceSettings } from "./settings";

/**
 * Publishing one year's historical performance (`package_performance:publish`, maker-checker; the super admin may act alone, without a step-up
 * code: no money moves). Raising writes the row and its audit entry first (service.ts); the approval's `execute()` is the only thing that
 * publishes, in the same transaction as the decision:
 *
 *   - under the package's performance lock and the row's lock, it is still the pending figure this request was raised for;
 *   - the year is worked out again on the books as they are now: anything that stops it now (a period not ready, too few investors under the
 *     setting in force) is 409 PERFORMANCE_NOT_READY, and a different inputs hash (the credits it was made from changed) is 409
 *     PERFORMANCE_INPUTS_CHANGED; either way nothing is published and the request stays pending (withdraw it and raise the year again);
 *   - the row becomes `published`. Investors read it from GET /packages/:id/performance; nobody is notified.
 *
 * A rejection settles lazily (service.ts), a withdrawal runs the hook below, a reversal of an overlapping period retracts it (retract.ts).
 */

type Tx = Prisma.TransactionClient;

async function executePublish(tx: Tx, ctx: ApprovalExecutionContext) {
  const probe = await tx.packagePerformanceYear.findUnique({ where: { id: ctx.entityId }, select: { packageId: true } });
  if (!probe) throw new ConflictError("This performance figure no longer exists.");
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`package_performance:${probe.packageId}`}))`;
  await tx.$queryRaw`SELECT id FROM package_performance_years WHERE id = ${ctx.entityId}::uuid FOR UPDATE`;
  const row = await tx.packagePerformanceYear.findUniqueOrThrow({ where: { id: ctx.entityId } });
  if (row.status !== "pending_approval" || row.approvalRequestId !== ctx.requestId) throw new ConflictError("This performance figure is no longer waiting for approval.");

  const { minInvestors } = await getPerformanceSettings(tx);
  const assessment = await assessYear(tx, row.packageId, row.year, minInvestors);
  if (assessment.blockers.length > 0 || !assessment.figure) {
    const blockers = assessment.blockers.length > 0 ? assessment.blockers : [{ code: "nothing_credited", message: `Nothing was credited to investors in this package in ${row.year}.` }];
    throw new AppError(409, "PERFORMANCE_NOT_READY", `${blockers[0].message} Withdraw this request and raise the year again when it is ready.`, { blockers });
  }
  if (assessment.figure.inputsHash !== row.inputsHash || isoDay(assessment.window.from) !== isoDay(row.fromDate)) {
    throw new AppError(
      409,
      "PERFORMANCE_INPUTS_CHANGED",
      `The credits the ${row.year} figure was made from have changed since it was raised, so it was not published. Withdraw this request and raise the year again to see the new figure.`,
      { raisedPct: row.averageAnnualReturnPct.toFixed(1), nowPct: assessment.figure.averageAnnualReturnPct.toFixed(1) },
    );
  }

  const decider = await approvalDeciderActor(tx, ctx.requestId);
  const now = new Date();
  await tx.packagePerformanceYear.update({ where: { id: row.id }, data: { status: "published", decidedAt: now, publishedAt: now } });
  await auditLog(tx, {
    actor: decider.id ?? row.raisedBy,
    action: "package_performance_published",
    entity: "package_performance",
    entityId: row.id,
    details: { requestId: ctx.requestId, packageId: row.packageId, year: row.year, averageAnnualReturnPct: row.averageAnnualReturnPct.toFixed(1), inputsHash: row.inputsHash },
  });
  return { notificationIds: [] as string[] };
}

async function resolvePerformanceSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const rows = await db.packagePerformanceYear.findMany({ where: { id: { in: entries.map((e) => e.entityId) } }, select: { id: true, package: { select: { name: true } } } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const row = byId.get(entry.entityId);
    if (row) out.set(entry.key, { ...NULL_APPROVAL_SUBJECT, packageName: row.package.name });
  }
  return out;
}

/** What the approver reads: the year, the figure and how it was made, and (while it waits) whether working it out now still gives the same inputs. */
async function describePerformance(entityId: string) {
  const row = await prisma.packagePerformanceYear.findUnique({ where: { id: entityId }, include: { package: { select: { id: true, name: true } } } });
  if (!row) return null;
  const actors = await resolveActors(prisma, [row.raisedBy]);
  const partial = isoDay(row.fromDate) !== `${row.year}-01-01`;
  let now: { averageAnnualReturnPct: string | null; inputsUnchanged: boolean; blockers: { code: string; message: string }[] } | null = null;
  if (row.status === "pending_approval") {
    const assessment = await assessYear(prisma, row.packageId, row.year, (await getPerformanceSettings()).minInvestors);
    now = { averageAnnualReturnPct: assessment.figure?.averageAnnualReturnPct.toFixed(1) ?? null, inputsUnchanged: assessment.figure?.inputsHash === row.inputsHash, blockers: assessment.blockers };
  }
  return {
    package: row.package,
    year: row.year,
    from: isoDay(row.fromDate),
    to: isoDay(row.toDate),
    partial,
    label: yearLabel({ year: row.year, from: row.fromDate, partial }),
    performanceStatus: row.status,
    averageAnnualReturnPct: row.averageAnnualReturnPct.toFixed(1),
    investorCount: row.investorCount,
    minInvestors: row.minInvestors,
    creditedTotal: row.creditedTotal.toFixed(2),
    capitalDays: row.capitalDays.toFixed(2),
    rangeMinPct: row.rangeMinPct.toFixed(2),
    rangeMaxPct: row.rangeMaxPct.toFixed(2),
    now,
    madeBy: actorOf(row.raisedBy, actors),
    raisedAt: row.createdAt.toISOString(),
  };
}

registerApprovalAction({
  entityType: "package_performance",
  action: "publish",
  movesMoney: false,
  summary: "Publishes one year's historical performance of a package: the average annual return credited to its investors that year, shown on the investor's package page. It moves no money.",
  raiserRoles: PACKAGE_PERFORMANCE_RAISER_ROLES,
  approverRoles: PACKAGE_PERFORMANCE_APPROVER_ROLES,
  computeFingerprint: async (tx, entityId) => {
    const row = await tx.packagePerformanceYear.findUnique({ where: { id: entityId }, select: { status: true, inputsHash: true } });
    return row ? `${row.status}:${row.inputsHash}` : "missing";
  },
  describe: (entityId) => describePerformance(entityId),
  resolveSubjects: resolvePerformanceSubjects,
  execute: executePublish,
  onWithdrawn: async (tx, ctx) => {
    const moved = await tx.packagePerformanceYear.updateMany({ where: { id: ctx.entityId, status: "pending_approval", approvalRequestId: ctx.requestId }, data: { status: "withdrawn", decidedAt: new Date() } });
    if (moved.count > 0) await auditLog(tx, { actor: ctx.withdrawnBy, action: "package_performance_withdrawn", entity: "package_performance", entityId: ctx.entityId, details: { requestId: ctx.requestId } });
  },
});
