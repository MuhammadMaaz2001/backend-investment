import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { ProfitPeriod } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { AppError, ConflictError, NotFoundError, ValidationError } from "../errors/AppError";
import { PAYMENTS_ADMIN_ROLES } from "../config/constants";
import { enqueueDispatch } from "../notifications/service";
import { registerApprovalAction, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry } from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { approvalDeciderActor } from "../investments/events";
import { enqueueAccrual } from "../jobs/profitAccrual";
import { tiersView } from "../packages/terms";
import { daysInPeriod } from "./calc";
import { computePreview, previewDigest, rowFrom, totalsOf, type PeriodPreview, type PreviewRow } from "./preview";
import { fullDate, inputsOf, isoDate, loadPeriodOrThrow, lockPeriod, parseDate, periodView, periodViews, settleRejectedPeriods, todayUtc } from "./periodCommon";
import type { CreatePeriodInput, ListPeriodsQueryInput, RaisePeriodInput, UpdatePeriodInput } from "./adminSchema";
import { BRAND } from "../config/brand";

// Profit periods: an admin enters, per package, the dates, an ANNUAL profit rate (negative for a loss) and the
// investor's share; the system works out every investment's credit with returns/calc.ts (the one pure
// function the preview and the accrual job both use). Drafts are edited freely; publishing goes through the
// approvals framework (maker != checker; the super admin acts directly) with the whole preview in the
// request's fingerprint; on approval a BullMQ job writes the distributions and their postings.
// Published periods are immutable: reversal is returns/reversal.ts, and anything a payout has used is
// corrected by a later period.

/** Who may draft, edit, preview and raise a period (and raise its reversal). */
export const PERIOD_RAISER_ROLES: string[] = PAYMENTS_ADMIN_ROLES;
/** Who may approve one: another admin, or the super admin. The maker never decides their own. */
export const PERIOD_APPROVER_ROLES = ["admin", "super_admin"];

const LIVE_STATUSES = ["draft", "pending_approval", "published"] as const;

// ---------------------------------------------------------------- drafts

/** A period can be raised only from the day after its last day: true once `periodEnd` is before today (UTC). Kept here, not in periodCommon, so
 * `todayUtc` is read through that module's exports, which the covering-period dev script overrides to run as of another day. */
export function periodHasEnded(periodEnd: Date): boolean {
  return periodEnd < todayUtc();
}

/** A live period of the package sharing at least one day with [start, end] (both ends count), other than `exceptId`. */
export function findOverlappingPeriod(db: Prisma.TransactionClient | typeof prisma, packageId: string, start: Date, end: Date, exceptId?: string) {
  return db.profitPeriod.findFirst({
    where: { packageId, status: { in: [...LIVE_STATUSES] }, periodStart: { lte: end }, periodEnd: { gte: start }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    orderBy: { periodStart: "asc" },
  });
}

async function assertNoOverlap(db: Prisma.TransactionClient | typeof prisma, packageId: string, start: Date, end: Date, exceptId?: string) {
  const clash = await findOverlappingPeriod(db, packageId, start, end, exceptId);
  if (clash) {
    throw new ConflictError(
      `This package already has a period from ${fullDate(clash.periodStart)} to ${fullDate(clash.periodEnd)} that overlaps these dates. Two periods of one package cannot cover the same day.`,
    );
  }
}

function overlapFromDatabase(err: unknown): never {
  if (err instanceof Error && /profit_periods_no_overlap/.test(err.message)) {
    throw new ConflictError("This package already has a period that overlaps these dates. Two periods of one package cannot cover the same day.");
  }
  throw err;
}

function validateWindow(start: Date, end: Date) {
  if (end < start) throw new ValidationError({ field: "periodEnd", message: "The period cannot end before it starts." });
}

/** The investor share and its reason, judged against the package's CURRENT default. */
function resolveSplit(defaultPct: Prisma.Decimal, sharePct: Prisma.Decimal, reason: string | null | undefined) {
  if (sharePct.equals(defaultPct)) return { investorSharePct: sharePct, splitReason: null as string | null };
  if (!reason || reason.trim() === "") {
    throw new ValidationError({
      field: "splitReason",
      message: `The investor's share (${sharePct.toFixed(2)}%) is not the package's default (${defaultPct.toFixed(2)}%), so a reason is required.`,
    });
  }
  return { investorSharePct: sharePct, splitReason: reason.trim() };
}

export async function createPeriod(actorId: string, input: CreatePeriodInput, meta: { ip?: string | null } = {}) {
  const pkg = await prisma.package.findUnique({ where: { id: input.packageId } });
  if (!pkg) throw new NotFoundError("Package");
  const start = parseDate(input.periodStart);
  const end = parseDate(input.periodEnd);
  validateWindow(start, end);
  const split = resolveSplit(pkg.defaultInvestorSharePct, new Prisma.Decimal(input.investorSharePct ?? pkg.defaultInvestorSharePct.toString()), input.splitReason);

  const now = new Date();
  const created = await prisma
    .$transaction(async (tx) => {
      await assertNoOverlap(tx, pkg.id, start, end);
      const row = await tx.profitPeriod.create({
        data: {
          packageId: pkg.id,
          periodStart: start,
          periodEnd: end,
          rateAnnual: input.rateAnnual,
          investorSharePct: split.investorSharePct,
          packageDefaultSharePct: pkg.defaultInvestorSharePct,
          splitReason: split.splitReason,
          status: "draft",
          createdBy: actorId,
          createdAt: now,
          updatedAt: now,
        },
      });
      await auditLog(tx, {
        actor: actorId,
        action: "profit_period_created",
        entity: "profit_period",
        entityId: row.id,
        details: { packageId: pkg.id, periodStart: input.periodStart, periodEnd: input.periodEnd, rateAnnual: row.rateAnnual.toFixed(4), investorSharePct: row.investorSharePct.toFixed(2), splitReason: row.splitReason },
        ip: meta.ip ?? undefined,
      });
      return row;
    })
    .catch(overlapFromDatabase);
  return { period: await periodView(prisma, created.id) };
}

export async function updatePeriod(actorId: string, id: string, input: UpdatePeriodInput, meta: { ip?: string | null } = {}) {
  await settleRejectedPeriods(prisma);
  await prisma
    .$transaction(async (tx) => {
      const period = await lockPeriod(tx, id);
      if (period.status !== "draft") {
        throw new ConflictError(
          period.status === "pending_approval"
            ? "This period is waiting for approval and cannot be changed. Withdraw the request first, then edit it."
            : "A published period cannot be changed. If no payout has used it, it can be reversed and entered again.",
        );
      }
      const pkg = await tx.package.findUniqueOrThrow({ where: { id: period.packageId } });
      const start = input.periodStart ? parseDate(input.periodStart) : period.periodStart;
      const end = input.periodEnd ? parseDate(input.periodEnd) : period.periodEnd;
      validateWindow(start, end);
      const share = input.investorSharePct !== undefined ? new Prisma.Decimal(input.investorSharePct) : period.investorSharePct;
      const reason = input.splitReason !== undefined ? input.splitReason : period.splitReason;
      const split = resolveSplit(pkg.defaultInvestorSharePct, share, reason);
      await assertNoOverlap(tx, pkg.id, start, end, id);
      const updated = await tx.profitPeriod.update({
        where: { id },
        data: {
          periodStart: start,
          periodEnd: end,
          rateAnnual: input.rateAnnual ?? period.rateAnnual,
          investorSharePct: split.investorSharePct,
          packageDefaultSharePct: pkg.defaultInvestorSharePct,
          splitReason: split.splitReason,
          updatedAt: new Date(),
        },
      });
      await auditLog(tx, {
        actor: actorId,
        action: "profit_period_updated",
        entity: "profit_period",
        entityId: id,
        details: {
          from: { periodStart: isoDate(period.periodStart), periodEnd: isoDate(period.periodEnd), rateAnnual: period.rateAnnual.toFixed(4), investorSharePct: period.investorSharePct.toFixed(2), splitReason: period.splitReason },
          to: { periodStart: isoDate(updated.periodStart), periodEnd: isoDate(updated.periodEnd), rateAnnual: updated.rateAnnual.toFixed(4), investorSharePct: updated.investorSharePct.toFixed(2), splitReason: updated.splitReason },
        },
        ip: meta.ip ?? undefined,
      });
    })
    .catch(overlapFromDatabase);
  return { period: await periodView(prisma, id) };
}

export async function deletePeriod(actorId: string, id: string, meta: { ip?: string | null } = {}) {
  await settleRejectedPeriods(prisma);
  await prisma.$transaction(async (tx) => {
    const period = await lockPeriod(tx, id);
    if (period.status !== "draft") throw new ConflictError("Only a draft period can be deleted. A published one is reversed instead.");
    await tx.profitPeriod.delete({ where: { id } });
    await auditLog(tx, {
      actor: actorId,
      action: "profit_period_deleted",
      entity: "profit_period",
      entityId: id,
      details: { packageId: period.packageId, periodStart: isoDate(period.periodStart), periodEnd: isoDate(period.periodEnd), rateAnnual: period.rateAnnual.toFixed(4) },
      ip: meta.ip ?? undefined,
    });
  });
}

// ---------------------------------------------------------------- reads

export async function listPeriods(query: ListPeriodsQueryInput) {
  await settleRejectedPeriods(prisma);
  const where: Prisma.ProfitPeriodWhereInput = { ...(query.packageId ? { packageId: query.packageId } : {}), ...(query.status ? { status: query.status } : {}) };
  const [rows, total] = await Promise.all([
    prisma.profitPeriod.findMany({ where, orderBy: [{ periodStart: "desc" }, { createdAt: "desc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize, include: { package: { select: { id: true, name: true } } } }),
    prisma.profitPeriod.count({ where }),
  ]);
  const counts = await prisma.distribution.groupBy({ by: ["profitPeriodId"], where: { profitPeriodId: { in: rows.map((r) => r.id) } }, _count: { _all: true } });
  const countOf = new Map(counts.map((c) => [c.profitPeriodId, c._count._all]));
  const views = await periodViews(prisma, rows);
  return { periods: views.map((v) => ({ ...v, distributionCount: countOf.get(v.id) ?? 0 })), total, page: query.page, pageSize: query.pageSize };
}

/** A read-only summary of the package's terms, so a finance admin (who cannot open the package screens) can see what applies. */
async function termsSummary(packageId: string) {
  const pkg = await prisma.package.findUniqueOrThrow({ where: { id: packageId }, include: { roiTiers: true } });
  return {
    packageId: pkg.id,
    name: pkg.name,
    isDynamic: pkg.isDynamic,
    tenureYears: pkg.tenureYears,
    defaultInvestorSharePct: pkg.defaultInvestorSharePct.toFixed(2),
    roiMin: pkg.roiMin ? pkg.roiMin.toFixed(2) : null,
    roiMax: pkg.roiMax ? pkg.roiMax.toFixed(2) : null,
    roiTiers: tiersView(pkg.roiTiers),
  };
}

export async function getPeriod(id: string) {
  await settleRejectedPeriods(prisma);
  const period = await loadPeriodOrThrow(prisma, id);
  return {
    period: await periodView(prisma, id),
    terms: await termsSummary(period.packageId),
    distributionCount: await prisma.distribution.count({ where: { profitPeriodId: id } }),
  };
}

/** One reason the server will refuse to raise or publish a period: a stable `code` for the client to branch on, and a plain `message` to show. */
export interface PeriodBlocker {
  code: string;
  message: string;
}

/** Why a period cannot be raised (or, at approval, still published). Empty = ready. The one list the preview shows and the raise and the publish refuse on. */
async function readinessBlockers(db: Prisma.TransactionClient | typeof prisma, period: ProfitPeriod, preview: PeriodPreview): Promise<PeriodBlocker[]> {
  const blockers: PeriodBlocker[] = [];
  const clash = await findOverlappingPeriod(db, period.packageId, period.periodStart, period.periodEnd, period.id);
  if (clash) {
    blockers.push({ code: "period_overlap", message: `This package already has a period from ${fullDate(clash.periodStart)} to ${fullDate(clash.periodEnd)} that overlaps these dates. Two periods of one package cannot cover the same day.` });
  }
  if (!periodHasEnded(period.periodEnd)) {
    blockers.push({ code: "period_not_ended", message: `The period has not ended yet (it ends on ${fullDate(period.periodEnd)}). It can be raised for publishing from the day after.` });
  }
  const earlierWaiting = await db.profitPeriod.findFirst({ where: { packageId: period.packageId, periodStart: { lt: period.periodStart }, id: { not: period.id }, status: { in: ["draft", "pending_approval"] } }, orderBy: { periodStart: "asc" } });
  if (earlierWaiting) {
    blockers.push({
      code: "earlier_period_not_published",
      message: `An earlier period of this package (${fullDate(earlierWaiting.periodStart)} to ${fullDate(earlierWaiting.periodEnd)}) has not been published yet. Publish it, or delete it, first: each period builds on the one before.`,
    });
  }
  const earlierAccruing = await db.profitPeriod.findFirst({ where: { packageId: period.packageId, periodStart: { lt: period.periodStart }, id: { not: period.id }, status: "published", accrualCompletedAt: null } });
  if (earlierAccruing) {
    blockers.push({ code: "earlier_period_accruing", message: `The earlier period ending ${fullDate(earlierAccruing.periodEnd)} is still being applied to the investments. Try again once it has finished.` });
  }
  if (preview.unresolved.length > 0) {
    const n = preview.unresolved.length;
    blockers.push({
      code: "roi_range_missing",
      message: `${n} investment${n === 1 ? " has" : "s have"} no ROI range on record (${preview.unresolved.slice(0, 5).map((u) => u.internalRef).join(", ")}${n > 5 ? ", ..." : ""}), so what ${n === 1 ? "it is" : "they are"} owed cannot be worked out. A super admin must supply the range first.`,
    });
  }
  if (preview.rows.length === 0 && preview.unresolved.length === 0) {
    blockers.push({ code: "no_active_investment", message: "No investment of this package was active during the period, so there is nothing to publish." });
  }
  return blockers;
}

/**
 * Everything that stands between a period and being raised: the single source for the preview's `blockers` and for the raise's refusal, so the two can
 * never disagree. A period that is not a draft is refused first (`period_not_draft`); a published or reversed one has nothing else to check. A draft or a
 * waiting period is calculated now, and the readiness reasons follow.
 */
async function periodBlockers(db: Prisma.TransactionClient | typeof prisma, period: ProfitPeriod): Promise<{ blockers: PeriodBlocker[]; preview: PeriodPreview | null }> {
  const blockers: PeriodBlocker[] = [];
  if (period.status !== "draft") {
    blockers.push({ code: "period_not_draft", message: `Only a draft period can be raised for publishing (this one is ${period.status.replace("_", " ")}).` });
  }
  if (period.status !== "draft" && period.status !== "pending_approval") return { blockers, preview: null };
  const preview = await computePreview(db, inputsOf(period));
  blockers.push(...(await readinessBlockers(db, period, preview)));
  return { blockers, preview };
}

/** Not blocking, but worth a look. */
async function warningsFor(period: ProfitPeriod): Promise<string[]> {
  const warnings: string[] = [];
  const previous = await prisma.profitPeriod.findFirst({ where: { packageId: period.packageId, periodEnd: { lt: period.periodStart }, status: { in: ["published", "pending_approval"] } }, orderBy: { periodEnd: "desc" } });
  if (previous) {
    const gap = Math.round((period.periodStart.getTime() - previous.periodEnd.getTime()) / 86_400_000) - 1;
    if (gap > 0) warnings.push(`There is a gap of ${gap} day${gap === 1 ? "" : "s"} between the previous period (ending ${fullDate(previous.periodEnd)}) and this one. Those days earn nothing.`);
  }
  return warnings;
}

export async function getPreview(id: string) {
  await settleRejectedPeriods(prisma);
  const period = await loadPeriodOrThrow(prisma, id);
  if (period.status === "published" || period.status === "reversed") {
    const rows = await prisma.distribution.findMany({ where: { profitPeriodId: id }, orderBy: { investmentId: "asc" }, include: { investment: { select: { id: true, internalRef: true, principal: true, startDate: true, maturityDate: true, investor: { select: { id: true, fullName: true, investorRfid: true } } } } } });
    const previewRows: PreviewRow[] = rows.map((d) =>
      rowFrom(d.investment, d.daysActive, d.daysInPeriod, { min: d.roiMinAnnual, max: d.roiMaxAnnual }, {
        grossAmount: d.grossAmount,
        actualInvestorShare: d.actualInvestorShare,
        bricketxShare: d.bricketxShare,
        floorAmount: d.floorAmount,
        capAmount: d.capAmount,
        creditedAmount: d.creditedAmount,
        outcome: d.outcome,
        floorTopupAmount: d.floorTopupAmount,
        lossCoveredAmount: d.lossCoveredAmount,
        bufferAdded: d.bufferAdded,
        bufferUsed: d.bufferUsed,
        advanceAdded: d.advanceAdded,
        advanceFloorPart: d.advanceFloorPart,
        advanceLossPart: d.advanceLossPart,
        advanceRepaid: d.advanceRepaid,
        bufferBefore: d.bufferBefore,
        bufferAfter: d.bufferAfter,
        advanceBefore: d.advanceBefore,
        advanceAfter: d.advanceAfter,
        poolNetAmount: d.grossAmount.plus(d.advanceAdded).minus(d.advanceRepaid),
      }),
    );
    const { blockers } = await periodBlockers(prisma, period);
    return { preview: { source: "stored" as const, daysInPeriod: daysInPeriod(period.periodStart, period.periodEnd), rows: previewRows, unresolved: [], totals: totalsOf(previewRows), warnings: [] as string[], blockers, canRaise: blockers.length === 0 } };
  }
  const { blockers, preview } = await periodBlockers(prisma, period);
  return { preview: { source: "calculated" as const, ...preview!, warnings: await warningsFor(period), blockers, canRaise: blockers.length === 0 } };
}

// ---------------------------------------------------------------- raising for publication

export async function raisePeriod(actor: { id: string; roles: string[] }, id: string, input: RaisePeriodInput, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  await settleRejectedPeriods(prisma);
  const { dto, notificationIds, afterCommit } = await prisma.$transaction(async (tx) => {
    const period = await lockPeriod(tx, id);
    // The same list the preview shows as `blockers`: the refusal carries exactly those codes.
    const { blockers, preview } = await periodBlockers(tx, period);
    if (blockers.length > 0 || !preview) throw new AppError(409, "PERIOD_NOT_READY", blockers[0].message, { blockers });

    // Moved to pending BEFORE raising, so the request's fingerprint sees the state it will be approved in (the same
    // order investment activation uses), and linked to the request before it exists: the super admin's direct
    // path runs execute() inside this very call, and it checks that link.
    const requestId = randomUUID();
    await tx.profitPeriod.update({ where: { id }, data: { status: "pending_approval", approvalRequestId: requestId, updatedAt: new Date() } });
    const raised = await raiseApprovalRequestInTx(
      tx,
      actor.id,
      actor.roles,
      {
        entityType: "profit_period",
        action: "publish",
        entityId: id,
        requestId,
        remarks: input.remarks,
        payload: { packageId: period.packageId, periodStart: isoDate(period.periodStart), periodEnd: isoDate(period.periodEnd), rateAnnual: period.rateAnnual.toFixed(4), investorSharePct: period.investorSharePct.toFixed(2), splitReason: period.splitReason },
        requestedAmount: preview.totals.creditedAmount,
      },
      meta,
    );
    await auditLog(tx, {
      actor: actor.id,
      action: "profit_period_raised",
      entity: "profit_period",
      entityId: id,
      details: { requestId, investments: preview.totals.investments, creditedAmount: preview.totals.creditedAmount, advanceAdded: preview.totals.advanceAdded, bricketxFundingNet: preview.totals.bricketxFundingNet },
      ip: meta.ip ?? undefined,
    });
    return raised;
  });
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  const view = await periodView(prisma, id);
  return { period: view, approvalRequest: { id: dto.id, status: dto.status, directBySuperAdmin: dto.directBySuperAdmin } };
}

// ---------------------------------------------------------------- the approval action

async function computePublishFingerprint(tx: Prisma.TransactionClient, periodId: string): Promise<string> {
  const period = await tx.profitPeriod.findUnique({ where: { id: periodId } });
  if (!period) return "missing";
  const preview = await computePreview(tx, inputsOf(period));
  return `${period.status}:${previewDigest(inputsOf(period), preview)}`;
}

async function publishPeriod(tx: Prisma.TransactionClient, ctx: ApprovalExecutionContext) {
  const period = await lockPeriod(tx, ctx.entityId);
  if (period.status !== "pending_approval" || period.approvalRequestId !== ctx.requestId) {
    throw new ConflictError("This period is no longer waiting for approval, so it cannot be published.");
  }
  // Fresh, not trusted from raise time: the same checks the raise made.
  const preview = await computePreview(tx, inputsOf(period));
  const blockers = await readinessBlockers(tx, period, preview);
  if (blockers.length > 0) throw new ConflictError(blockers[0].message);

  const decider = await approvalDeciderActor(tx, ctx.requestId);
  const now = new Date();
  await tx.profitPeriod.update({ where: { id: period.id }, data: { status: "published", publishedAt: now, publishedBy: decider.id, updatedAt: now } });
  await auditLog(tx, {
    actor: decider.id ?? period.createdBy,
    action: "profit_period_published",
    entity: "profit_period",
    entityId: period.id,
    details: { requestId: ctx.requestId, investments: preview.totals.investments, creditedAmount: preview.totals.creditedAmount },
  });
  // The accrual job reads what this transaction wrote, so it is queued only once it has committed.
  return { afterCommit: () => enqueueAccrual(period.id) };
}

async function resolvePeriodSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const periods = await db.profitPeriod.findMany({ where: { id: { in: entries.map((e) => e.entityId) } }, include: { package: { select: { name: true } } } });
  const byId = new Map(periods.map((p) => [p.id, p]));
  const out = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const p = byId.get(entry.entityId);
    if (!p) continue;
    out.set(entry.key, {
      investorId: null,
      investorName: null,
      investorEmail: null,
      investorRfid: null,
      investmentId: null,
      internalRef: null,
      packageName: p.package.name,
      accountLast4: null,
      accountDetailsChangedAt: null,
      accountDetailsNote: null,
      accountChangedAfterRaised: null,
      amount: null,
      currency: null,
    });
  }
  return out;
}

async function describePeriod(periodId: string) {
  const period = await prisma.profitPeriod.findUnique({ where: { id: periodId }, include: { package: { select: { name: true } } } });
  if (!period) return null;
  const preview = period.status === "pending_approval" ? await computePreview(prisma, inputsOf(period)) : null;
  return {
    periodStatus: period.status,
    packageName: period.package.name,
    periodStart: isoDate(period.periodStart),
    periodEnd: isoDate(period.periodEnd),
    rateAnnual: period.rateAnnual.toFixed(4),
    investorSharePct: period.investorSharePct.toFixed(2),
    splitReason: period.splitReason,
    totals: preview?.totals ?? null,
  };
}

registerApprovalAction({
  entityType: "profit_period",
  action: "publish",
  movesMoney: true,
  summary: `Publishes a profit period: every active investment of the package is credited its share (kept within its ROI range) and the buffer and ${BRAND.companyWord} advance move as the preview showed.`,
  raiserRoles: PERIOD_RAISER_ROLES,
  approverRoles: PERIOD_APPROVER_ROLES,
  computeFingerprint: computePublishFingerprint,
  describe: (entityId) => describePeriod(entityId),
  resolveSubjects: resolvePeriodSubjects,
  execute: publishPeriod,
  onWithdrawn: async (tx, ctx) => {
    const period = await lockPeriod(tx, ctx.entityId);
    if (period.status === "pending_approval" && period.approvalRequestId === ctx.requestId) {
      await tx.profitPeriod.update({ where: { id: period.id }, data: { status: "draft", approvalRequestId: null, updatedAt: new Date() } });
      await auditLog(tx, { actor: ctx.withdrawnBy, action: "profit_period_withdrawn", entity: "profit_period", entityId: period.id, details: { requestId: ctx.requestId } });
    }
  },
});

export { describePeriod, resolvePeriodSubjects };
