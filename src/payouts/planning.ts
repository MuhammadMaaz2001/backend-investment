import { Prisma } from "../generated/prisma/client";
import type { Investment, PayoutFrequency } from "../generated/prisma/client";
import type { prisma } from "../lib/prisma";
import { planPayout, type PayoutPlan, type Span } from "./cadence";

type Db = Prisma.TransactionClient | typeof prisma;
const ZERO = new Prisma.Decimal(0);

/** The statuses of a payout line that is still in play: nothing else may be built for its investment. */
export const OPEN_LINE_STATUSES = ["scheduled", "pending_approval", "approved", "held", "sent", "failed"] as const;
/** A line that is built or waiting but not yet raised: the builder may still change it. */
export const BUILDABLE_LINE_STATUSES = ["scheduled", "held"] as const;

export interface PlannedDistribution {
  id: string;
  creditedAmount: Prisma.Decimal;
  capAmount: Prisma.Decimal;
  periodId: string;
  periodStart: Date;
  periodEnd: Date;
}

export type PlanInvestment = Pick<Investment, "id" | "investorId" | "packageId" | "status" | "payoutFrequency" | "startDate" | "maturityDate" | "internalRef">;

export interface InvestmentPlanState {
  investmentId: string;
  plan: PayoutPlan;
  /** The distributions this payout would pay (only for a `line` plan). */
  eligible: PlannedDistribution[];
  gross: Prisma.Decimal;
  capTotal: Prisma.Decimal;
  /** What is credited but unpaid in total, whatever the plan (shown for an investment that is waiting). */
  unpaidTotal: Prisma.Decimal;
  paidThrough: Date | null;
}

/**
 * What each investment's next payout is, as of `today`, from the records as they stand (read-only). Used by the
 * builder (for one investment, under its lock) and by the "waiting for a profit period" read (for all of them).
 * `ownLineIds` names a line the investment already has in play: its own distributions count as unpaid.
 *
 * The profit periods that may count are those the investment has a live, unpaid distribution in, that are
 * published and fully applied, and that have no reversal waiting for a decision.
 */
export async function planInvestments(
  db: Db,
  investments: PlanInvestment[],
  today: Date,
  ownLineIds: Map<string, string> = new Map(),
): Promise<Map<string, InvestmentPlanState>> {
  const out = new Map<string, InvestmentPlanState>();
  if (investments.length === 0) return out;
  const ids = investments.map((i) => i.id);

  const ownIds = [...ownLineIds.values()];
  const rows = await db.distribution.findMany({
    where: {
      investmentId: { in: ids },
      status: "accrued",
      OR: [{ payoutId: null }, ...(ownIds.length > 0 ? [{ payoutId: { in: ownIds } }] : [])],
      profitPeriod: { status: "published", accrualCompletedAt: { not: null } },
    },
    include: { profitPeriod: { select: { id: true, periodStart: true, periodEnd: true, reversalApprovalRequestId: true } } },
    orderBy: [{ investmentId: "asc" }, { id: "asc" }],
  });

  const reversalIds = [...new Set(rows.map((r) => r.profitPeriod.reversalApprovalRequestId).filter((v): v is string => Boolean(v)))];
  const pendingReversal = new Set(
    reversalIds.length === 0 ? [] : (await db.approvalRequest.findMany({ where: { id: { in: reversalIds }, status: "pending" }, select: { id: true } })).map((r) => r.id),
  );

  const paid = await db.payout.groupBy({ by: ["investmentId"], where: { investmentId: { in: ids }, status: "paid" }, _max: { coveredThrough: true } });
  const paidThrough = new Map(paid.map((p) => [p.investmentId, p._max.coveredThrough]));

  const byInvestment = new Map<string, PlannedDistribution[]>();
  for (const r of rows) {
    if (r.profitPeriod.reversalApprovalRequestId && pendingReversal.has(r.profitPeriod.reversalApprovalRequestId)) continue;
    const list = byInvestment.get(r.investmentId) ?? [];
    list.push({ id: r.id, creditedAmount: r.creditedAmount, capAmount: r.capAmount, periodId: r.profitPeriod.id, periodStart: r.profitPeriod.periodStart, periodEnd: r.profitPeriod.periodEnd });
    byInvestment.set(r.investmentId, list);
  }

  for (const inv of investments) {
    const dists = byInvestment.get(inv.id) ?? [];
    const through = paidThrough.get(inv.id) ?? null;
    const unpaidTotal = dists.reduce((t, d) => t.plus(d.creditedAmount), ZERO);
    if (!inv.payoutFrequency || !inv.startDate || !inv.maturityDate || (inv.status !== "active" && inv.status !== "matured")) {
      out.set(inv.id, { investmentId: inv.id, plan: { kind: "not_due" }, eligible: [], gross: ZERO, capTotal: ZERO, unpaidTotal, paidThrough: through });
      continue;
    }
    const spans: Span[] = dists.map((d) => ({ start: d.periodStart, end: d.periodEnd }));
    const plan = planPayout({
      frequency: inv.payoutFrequency as PayoutFrequency,
      status: inv.status,
      startDate: inv.startDate,
      maturityDate: inv.maturityDate,
      today,
      paidThrough: through,
      spans,
    });
    let eligible: PlannedDistribution[] = [];
    if (plan.kind === "line") {
      eligible = dists.filter((d) => plan.periodEndLimit === null || d.periodEnd.getTime() <= plan.periodEndLimit.getTime());
    }
    out.set(inv.id, {
      investmentId: inv.id,
      plan,
      eligible,
      gross: eligible.reduce((t, d) => t.plus(d.creditedAmount), ZERO),
      capTotal: eligible.reduce((t, d) => t.plus(d.capAmount), ZERO),
      unpaidTotal,
      paidThrough: through,
    });
  }
  return out;
}
