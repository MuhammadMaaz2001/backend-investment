import { Prisma } from "../generated/prisma/client";
import type { ProfitPeriod } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { actorOf, resolveActors } from "../lib/actors";
import { NotFoundError } from "../errors/AppError";
import type { PeriodInputs } from "./preview";

type Db = Prisma.TransactionClient | typeof prisma;

export const parseDate = (s: string): Date => new Date(`${s}T00:00:00.000Z`);
export const isoDate = (d: Date): string => d.toISOString().slice(0, 10);
/** A date as a person reads it: "30 September 2026". */
export const fullDate = (d: Date): string => d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export function todayUtc(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export function inputsOf(p: ProfitPeriod): PeriodInputs {
  return { id: p.id, packageId: p.packageId, periodStart: p.periodStart, periodEnd: p.periodEnd, rateAnnual: p.rateAnnual, investorSharePct: p.investorSharePct };
}

export async function lockPeriod(tx: Prisma.TransactionClient, id: string): Promise<ProfitPeriod> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM profit_periods WHERE id = ${id}::uuid FOR UPDATE`;
  if (rows.length === 0) throw new NotFoundError("Profit period");
  return tx.profitPeriod.findUniqueOrThrow({ where: { id } });
}

/**
 * A period whose publishing request was rejected (or withdrawn) goes back to draft so it can be edited again.
 * There is no rejection hook in the approvals framework, so this is done lazily, the way refunds settle a
 * rejected request: at the start of every read and every edit. Idempotent.
 */
export async function settleRejectedPeriods(db: Db): Promise<void> {
  await db.$executeRaw`
    UPDATE profit_periods p SET status = 'draft', approval_request_id = NULL, updated_at = ${new Date()}
    WHERE p.status = 'pending_approval'
      AND EXISTS (SELECT 1 FROM approval_requests a WHERE a.id = p.approval_request_id AND a.status IN ('rejected', 'withdrawn'))`;
}

export async function loadPeriodOrThrow(db: Db, id: string): Promise<ProfitPeriod> {
  const period = await db.profitPeriod.findUnique({ where: { id } });
  if (!period) throw new NotFoundError("Profit period");
  return period;
}

export async function periodViews(db: Db, periods: (ProfitPeriod & { package: { id: string; name: string } })[]) {
  const actors = await resolveActors(db, periods.flatMap((p) => [p.createdBy, p.publishedBy, p.reversedBy]));
  return periods.map((p) => ({
    id: p.id,
    package: { id: p.package.id, name: p.package.name },
    periodStart: isoDate(p.periodStart),
    periodEnd: isoDate(p.periodEnd),
    rateAnnual: p.rateAnnual.toFixed(4),
    investorSharePct: p.investorSharePct.toFixed(2),
    packageDefaultSharePct: p.packageDefaultSharePct.toFixed(2),
    splitReason: p.splitReason,
    status: p.status,
    createdBy: actorOf(p.createdBy, actors),
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
    approvalRequestId: p.approvalRequestId,
    publishedAt: p.publishedAt ? p.publishedAt.toISOString() : null,
    publishedBy: actorOf(p.publishedBy, actors),
    accrualCompletedAt: p.accrualCompletedAt ? p.accrualCompletedAt.toISOString() : null,
    reversedAt: p.reversedAt ? p.reversedAt.toISOString() : null,
    reversedBy: actorOf(p.reversedBy, actors),
    reversalApprovalRequestId: p.reversalApprovalRequestId,
  }));
}

export async function periodView(db: Db, id: string) {
  const period = await db.profitPeriod.findUnique({ where: { id }, include: { package: { select: { id: true, name: true } } } });
  if (!period) throw new NotFoundError("Profit period");
  return (await periodViews(db, [period]))[0];
}
