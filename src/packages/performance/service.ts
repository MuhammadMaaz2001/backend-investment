import { randomUUID } from "node:crypto";
import { Prisma, type PackagePerformanceYear } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { auditLog, type AuditContext } from "../../lib/auditLog";
import { actorOf, resolveActors } from "../../lib/actors";
import { AppError, ConflictError, NotFoundError } from "../../errors/AppError";
import { PACKAGE_HOLDING_STATUSES } from "../../config/constants";
import { enqueueDispatch } from "../../notifications/service";
import { raiseApprovalRequestInTx, runAfterCommit } from "../../approvals/service";
import { isoDay } from "../../payouts/cadence";
import { assessYear, candidateYears, firstEarningDay, yearLabel, type YearAssessment } from "./calc";
import { getPerformanceSettings } from "./settings";
import { PERFORMANCE_NOTE } from "./wording";
// Loading this module registers the approval action that publishes a year's figure.
import "./approval";

/**
 * Historical performance on package pages: the admin's view of every year (with a preview of its figure and what stops it), raising one
 * year's figure for approval, and the investor's read of the published ones. How a figure is made is calc.ts; how it is approved, approval.ts;
 * how a reversal retracts it, retract.ts.
 */

type Tx = Prisma.TransactionClient;

/** Serialises everything that writes a package's figures (a raise, an approval, a reversal's retraction). */
export const lockPackagePerformance = (tx: Tx, packageId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`package_performance:${packageId}`}))`;

/** A figure whose request was rejected is marked rejected here, before anything reads figures. Idempotent. The framework audits the decision itself. */
export async function settleRejectedPerformance(): Promise<void> {
  const rejected = await prisma.$queryRaw<{ id: string; decidedAt: Date | null }[]>`
    SELECT p.id, a.decided_at AS "decidedAt" FROM package_performance_years p
    JOIN approval_requests a ON a.id = p.approval_request_id
    WHERE p.status = 'pending_approval' AND a.status = 'rejected'`;
  for (const { id, decidedAt } of rejected) {
    await prisma.packagePerformanceYear.updateMany({ where: { id, status: "pending_approval" }, data: { status: "rejected", decidedAt: decidedAt ?? new Date() } });
  }
}

const pct = (d: Prisma.Decimal) => d.toFixed(1);

function figureView(f: NonNullable<YearAssessment["figure"]>) {
  return {
    averageAnnualReturnPct: pct(f.averageAnnualReturnPct),
    investorCount: f.investorCount,
    creditedTotal: f.creditedTotal.toFixed(2),
    capitalDays: f.capitalDays.toFixed(2),
    rangeMinPct: f.rangeMinPct.toFixed(2),
    rangeMaxPct: f.rangeMaxPct.toFixed(2),
  };
}

async function rowViews(rows: PackagePerformanceYear[]) {
  const actors = await resolveActors(prisma, rows.map((r) => r.raisedBy));
  return rows.map((r) => ({
    id: r.id,
    year: r.year,
    from: isoDay(r.fromDate),
    to: isoDay(r.toDate),
    partial: isoDay(r.fromDate) !== `${r.year}-01-01`,
    label: yearLabel({ year: r.year, from: r.fromDate, partial: isoDay(r.fromDate) !== `${r.year}-01-01` }),
    status: r.status,
    averageAnnualReturnPct: pct(r.averageAnnualReturnPct),
    investorCount: r.investorCount,
    minInvestors: r.minInvestors,
    creditedTotal: r.creditedTotal.toFixed(2),
    capitalDays: r.capitalDays.toFixed(2),
    rangeMinPct: r.rangeMinPct.toFixed(2),
    rangeMaxPct: r.rangeMaxPct.toFixed(2),
    approvalRequestId: r.approvalRequestId,
    raisedBy: actorOf(r.raisedBy, actors),
    raisedAt: r.createdAt.toISOString(),
    decidedAt: r.decidedAt?.toISOString() ?? null,
    publishedAt: r.publishedAt?.toISOString() ?? null,
    retractedAt: r.retractedAt?.toISOString() ?? null,
    retractedByPeriodId: r.retractedByPeriodId,
  }));
}

async function packageOrThrow(packageId: string) {
  const pkg = await prisma.package.findUnique({ where: { id: packageId }, select: { id: true, name: true, status: true } });
  if (!pkg) throw new NotFoundError("Package");
  return pkg;
}

/**
 * GET /admin/packages/:id/performance. Every year from the package's first earning year to the last one that ended (and any year that has a
 * figure), newest first: its live figure (waiting or published) if any, else a preview with `canRaise` and the `blockers` a raise would refuse
 * with (the same list), and the history of figures no longer live (rejected, withdrawn, retracted).
 */
export async function adminPerformanceView(packageId: string, now: Date = new Date()) {
  await settleRejectedPerformance();
  const pkg = await packageOrThrow(packageId);
  const { minInvestors } = await getPerformanceSettings();
  const rows = await prisma.packagePerformanceYear.findMany({ where: { packageId }, orderBy: [{ year: "desc" }, { createdAt: "desc" }] });
  const views = await rowViews(rows);
  const years = [...new Set([...candidateYears(await firstEarningDay(prisma, packageId), now), ...rows.map((r) => r.year)])].sort((a, b) => b - a);
  const out = [];
  for (const year of years) {
    const forYear = views.filter((v) => v.year === year);
    const live = forYear.find((v) => v.status === "pending_approval" || v.status === "published") ?? null;
    const assessment = live ? null : await assessYear(prisma, packageId, year, minInvestors, now);
    out.push({
      year,
      from: live?.from ?? isoDay(assessment!.window.from),
      to: live?.to ?? isoDay(assessment!.window.to),
      partial: live?.partial ?? assessment!.window.partial,
      label: live?.label ?? yearLabel(assessment!.window),
      current: live,
      preview: assessment?.figure ? figureView(assessment.figure) : null,
      canRaise: assessment !== null && assessment.figure !== null && assessment.blockers.length === 0,
      blockers: assessment?.blockers ?? [],
      history: forYear.filter((v) => v !== live),
    });
  }
  return { package: { id: pkg.id, name: pkg.name, status: pkg.status }, minInvestors, years: out };
}

/**
 * POST /admin/packages/:id/performance/:year. Works the figure out inside the transaction that records it, refuses with 409
 * PERFORMANCE_NOT_READY (`error.details.blockers`, the preview's list) when anything stops it, writes the row and its audit entry, then raises
 * `package_performance:publish` (maker-checker; the super admin's raise publishes at once).
 */
export async function raisePerformanceYear(actor: { id: string; roles: string[] }, packageId: string, year: number, meta: AuditContext & { userAgent?: string | null }) {
  await settleRejectedPerformance();
  await packageOrThrow(packageId);
  const { id, notificationIds, afterCommit, dto } = await prisma.$transaction(async (tx) => {
    await lockPackagePerformance(tx, packageId);
    const live = await tx.packagePerformanceYear.findFirst({ where: { packageId, year, status: { in: ["pending_approval", "published"] } }, select: { status: true } });
    if (live) throw new ConflictError(live.status === "published" ? `The figure for ${year} is already published.` : `A figure for ${year} is already waiting for approval.`);
    const { minInvestors } = await getPerformanceSettings(tx);
    const assessment = await assessYear(tx, packageId, year, minInvestors);
    if (assessment.blockers.length > 0 || !assessment.figure) {
      const blockers = assessment.blockers.length > 0 ? assessment.blockers : [{ code: "nothing_credited", message: `Nothing was credited to investors in this package in ${year}.` }];
      throw new AppError(409, "PERFORMANCE_NOT_READY", blockers[0].message, { blockers });
    }
    const f = assessment.figure;
    const id = randomUUID();
    const requestId = randomUUID();
    await tx.packagePerformanceYear.create({
      data: {
        id,
        packageId,
        year,
        fromDate: assessment.window.from,
        toDate: assessment.window.to,
        averageAnnualReturnPct: f.averageAnnualReturnPct,
        investorCount: f.investorCount,
        capitalDays: f.capitalDays,
        creditedTotal: f.creditedTotal,
        minInvestors,
        rangeMinPct: f.rangeMinPct,
        rangeMaxPct: f.rangeMaxPct,
        inputsHash: f.inputsHash,
        raisedBy: actor.id,
        approvalRequestId: requestId,
        createdAt: new Date(),
      },
    });
    // Written before the approval is raised: the super admin's raise executes at once and reads this row.
    await auditLog(tx, {
      actor: actor.id,
      action: "package_performance_raised",
      entity: "package_performance",
      entityId: id,
      details: { requestId, packageId, year, from: isoDay(assessment.window.from), averageAnnualReturnPct: pct(f.averageAnnualReturnPct), investorCount: f.investorCount, inputsHash: f.inputsHash },
      ip: meta.ip ?? undefined,
    });
    const raised = await raiseApprovalRequestInTx(
      tx,
      actor.id,
      actor.roles,
      {
        entityType: "package_performance",
        action: "publish",
        entityId: id,
        requestId,
        remarks: `Historical performance for ${yearLabel(assessment.window)}: ${pct(f.averageAnnualReturnPct)}% average annual return credited to ${f.investorCount} investors.`,
        payload: { performanceYearId: id, packageId, year },
      },
      { ip: meta.ip, userAgent: meta.userAgent },
    );
    return { id, ...raised };
  });
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  const [performanceYear] = await rowViews([await prisma.packagePerformanceYear.findUniqueOrThrow({ where: { id } })]);
  return { performanceYear, approvalRequest: { id: dto.id, status: dto.status, directBySuperAdmin: dto.directBySuperAdmin } };
}

async function userHoldsPackage(userId: string, packageId: string): Promise<boolean> {
  return (await prisma.investment.count({ where: { packageId, status: { in: [...PACKAGE_HOLDING_STATUSES] }, investor: { userId } } })) > 0;
}

/**
 * GET /packages/:id/performance (investor roles only; agents never see it). A published package's figures for any investor; an archived one's
 * only for someone who holds it; else 404. Only PUBLISHED figures, newest year first, each with its label and one-decimal figure, and the fixed
 * note. Nothing else of how a figure was made.
 */
export async function investorPerformanceView(packageId: string, userId: string) {
  const pkg = await prisma.package.findUnique({ where: { id: packageId }, select: { id: true, name: true, status: true } });
  const visible = pkg?.status === "published" || (pkg?.status === "archived" && (await userHoldsPackage(userId, packageId)));
  if (!pkg || !visible) throw new NotFoundError("Package");
  const rows = await prisma.packagePerformanceYear.findMany({ where: { packageId, status: "published" }, orderBy: { year: "desc" } });
  return {
    package: { id: pkg.id, name: pkg.name },
    years: rows.map((r) => {
      const partial = isoDay(r.fromDate) !== `${r.year}-01-01`;
      return { year: r.year, from: isoDay(r.fromDate), to: isoDay(r.toDate), partial, label: yearLabel({ year: r.year, from: r.fromDate, partial }), averageAnnualReturnPct: pct(r.averageAnnualReturnPct) };
    }),
    footnote: PERFORMANCE_NOTE,
  };
}
