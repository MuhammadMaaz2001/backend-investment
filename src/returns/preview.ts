import { createHash } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { prisma } from "../lib/prisma";
import { calculateReturns, daysActive, daysInPeriod, type ReturnsResult } from "./calc";

// What a profit period would do to every investment it touches - the SAME function the accrual job posts
// from (calculateReturns), computed from the same scope query and the same running balances, so what an
// approver is shown and what is posted can never differ. Read-only: nothing here writes.

type Db = Prisma.TransactionClient | typeof prisma;

export interface PeriodInputs {
  id: string;
  packageId: string;
  periodStart: Date;
  periodEnd: Date;
  rateAnnual: Prisma.Decimal;
  investorSharePct: Prisma.Decimal;
}

const ZERO = new Prisma.Decimal(0);
const f2 = (d: Prisma.Decimal) => d.toFixed(2);

export const SCOPE_STATUSES = ["active", "matured"] as const;

/** The investments a period reaches: signed, funded and activated, on this package, whose days (start date
 * inclusive up to maturity date exclusive) meet the period. Ordered by id. */
export async function loadScope(db: Db, period: Pick<PeriodInputs, "packageId" | "periodStart" | "periodEnd">) {
  const rows = await db.investment.findMany({
    where: {
      packageId: period.packageId,
      status: { in: [...SCOPE_STATUSES] },
      startDate: { not: null, lte: period.periodEnd },
      maturityDate: { not: null, gt: period.periodStart },
    },
    orderBy: { id: "asc" },
    include: { allocations: true, investor: { select: { id: true, fullName: true, investorRfid: true } } },
  });
  return rows
    .map((inv) => ({ inv, days: daysActive(period.periodStart, period.periodEnd, inv.startDate!, inv.maturityDate!) }))
    .filter((r) => r.days > 0);
}

/** Each investment's running buffer and advance as they stand after its latest live distribution in an EARLIER
 * period (a reversed one no longer counts). No distribution yet means zero for both. */
export async function balancesBefore(db: Db, investmentIds: string[], periodStart: Date): Promise<Map<string, { buffer: Prisma.Decimal; advance: Prisma.Decimal }>> {
  const out = new Map<string, { buffer: Prisma.Decimal; advance: Prisma.Decimal }>();
  if (investmentIds.length === 0) return out;
  const rows = await db.$queryRaw<{ investmentId: string; buffer: Prisma.Decimal; advance: Prisma.Decimal }[]>`
    SELECT DISTINCT ON (d.investment_id) d.investment_id AS "investmentId", d.buffer_after AS "buffer", d.advance_after AS "advance"
    FROM distributions d
    JOIN profit_periods p ON p.id = d.profit_period_id
    WHERE d.investment_id = ANY(${investmentIds}::uuid[]) AND d.status <> 'reversed' AND p.period_end < ${periodStart}
    ORDER BY d.investment_id, p.period_end DESC`;
  for (const r of rows) out.set(r.investmentId, { buffer: new Prisma.Decimal(r.buffer), advance: new Prisma.Decimal(r.advance) });
  return out;
}

export interface PreviewRow {
  investmentId: string;
  internalRef: string;
  investorId: string;
  investorName: string;
  investorRfid: string | null;
  principal: string;
  startDate: string;
  maturityDate: string;
  daysInPeriod: number;
  daysActive: number;
  roiMinAnnual: string;
  roiMaxAnnual: string;
  grossAmount: string;
  actualInvestorShare: string;
  bricketxShare: string;
  floorAmount: string;
  capAmount: string;
  creditedAmount: string;
  outcome: string;
  floorTopupAmount: string;
  lossCoveredAmount: string;
  bufferAdded: string;
  bufferUsed: string;
  advanceAdded: string;
  advanceFloorPart: string;
  advanceLossPart: string;
  advanceRepaid: string;
  bufferBefore: string;
  bufferAfter: string;
  advanceBefore: string;
  advanceAfter: string;
}

export interface PreviewTotals {
  investments: number;
  grossAmount: string;
  actualInvestorShare: string;
  bricketxShare: string;
  creditedAmount: string;
  bufferAdded: string;
  bufferUsed: string;
  advanceAdded: string;
  advanceFloorPart: string;
  advanceLossPart: string;
  advanceRepaid: string;
  /** What the company would put in of its own money: the new advances, less what comes back. */
  bricketxFundingNet: string;
  byOutcome: Record<string, number>;
}

export interface PeriodPreview {
  daysInPeriod: number;
  rows: PreviewRow[];
  /** Investments in scope that cannot be calculated (no frozen range): they block publishing. */
  unresolved: { investmentId: string; internalRef: string; reason: string }[];
  totals: PreviewTotals;
}

export function rowFrom(
  inv: { id: string; internalRef: string; principal: Prisma.Decimal; startDate: Date | null; maturityDate: Date | null; investor: { id: string; fullName: string; investorRfid: string | null } },
  days: number,
  periodDays: number,
  range: { min: Prisma.Decimal; max: Prisma.Decimal },
  r: ReturnsResult,
): PreviewRow {
  return {
    investmentId: inv.id,
    internalRef: inv.internalRef,
    investorId: inv.investor.id,
    investorName: inv.investor.fullName,
    investorRfid: inv.investor.investorRfid,
    principal: f2(inv.principal),
    startDate: inv.startDate!.toISOString().slice(0, 10),
    maturityDate: inv.maturityDate!.toISOString().slice(0, 10),
    daysInPeriod: periodDays,
    daysActive: days,
    roiMinAnnual: f2(range.min),
    roiMaxAnnual: f2(range.max),
    grossAmount: f2(r.grossAmount),
    actualInvestorShare: f2(r.actualInvestorShare),
    bricketxShare: f2(r.bricketxShare),
    floorAmount: f2(r.floorAmount),
    capAmount: f2(r.capAmount),
    creditedAmount: f2(r.creditedAmount),
    outcome: r.outcome,
    floorTopupAmount: f2(r.floorTopupAmount),
    lossCoveredAmount: f2(r.lossCoveredAmount),
    bufferAdded: f2(r.bufferAdded),
    bufferUsed: f2(r.bufferUsed),
    advanceAdded: f2(r.advanceAdded),
    advanceFloorPart: f2(r.advanceFloorPart),
    advanceLossPart: f2(r.advanceLossPart),
    advanceRepaid: f2(r.advanceRepaid),
    bufferBefore: f2(r.bufferBefore),
    bufferAfter: f2(r.bufferAfter),
    advanceBefore: f2(r.advanceBefore),
    advanceAfter: f2(r.advanceAfter),
  };
}

export function totalsOf(rows: PreviewRow[]): PreviewTotals {
  const sum = (pick: (r: PreviewRow) => string) => rows.reduce((t, r) => t.plus(pick(r)), ZERO);
  const byOutcome: Record<string, number> = {};
  for (const r of rows) byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + 1;
  const advanceAdded = sum((r) => r.advanceAdded);
  const advanceRepaid = sum((r) => r.advanceRepaid);
  return {
    investments: rows.length,
    grossAmount: f2(sum((r) => r.grossAmount)),
    actualInvestorShare: f2(sum((r) => r.actualInvestorShare)),
    bricketxShare: f2(sum((r) => r.bricketxShare)),
    creditedAmount: f2(sum((r) => r.creditedAmount)),
    bufferAdded: f2(sum((r) => r.bufferAdded)),
    bufferUsed: f2(sum((r) => r.bufferUsed)),
    advanceAdded: f2(advanceAdded),
    advanceFloorPart: f2(sum((r) => r.advanceFloorPart)),
    advanceLossPart: f2(sum((r) => r.advanceLossPart)),
    advanceRepaid: f2(advanceRepaid),
    bricketxFundingNet: f2(advanceAdded.minus(advanceRepaid)),
    byOutcome,
  };
}

/** The full preview of a period, from today's records. */
export async function computePreview(db: Db, period: PeriodInputs): Promise<PeriodPreview> {
  const scope = await loadScope(db, period);
  const balances = await balancesBefore(db, scope.map((s) => s.inv.id), period.periodStart);
  const periodDays = daysInPeriod(period.periodStart, period.periodEnd);
  const rows: PreviewRow[] = [];
  const unresolved: PeriodPreview["unresolved"] = [];
  for (const { inv, days } of scope) {
    if (inv.roiMinAnnual === null || inv.roiMaxAnnual === null) {
      unresolved.push({ investmentId: inv.id, internalRef: inv.internalRef, reason: "It has no ROI range on record, so what it is owed cannot be worked out." });
      continue;
    }
    const bal = balances.get(inv.id) ?? { buffer: ZERO, advance: ZERO };
    const result = calculateReturns({
      principal: inv.principal,
      rateAnnualPct: period.rateAnnual,
      investorSharePct: period.investorSharePct,
      roiMinAnnualPct: inv.roiMinAnnual,
      roiMaxAnnualPct: inv.roiMaxAnnual,
      daysActive: days,
      bufferBefore: bal.buffer,
      advanceBefore: bal.advance,
    });
    rows.push(rowFrom(inv, days, periodDays, { min: inv.roiMinAnnual, max: inv.roiMaxAnnual }, result));
  }
  return { daysInPeriod: periodDays, rows, unresolved, totals: totalsOf(rows) };
}

/** A digest of everything an approver is asked to approve: the period's own inputs and every figure of every
 * row. The approval's fingerprint carries it, so a change between raise and approve invalidates the approval. */
export function previewDigest(period: PeriodInputs, preview: PeriodPreview): string {
  const canonical = JSON.stringify({
    period: {
      packageId: period.packageId,
      start: period.periodStart.toISOString().slice(0, 10),
      end: period.periodEnd.toISOString().slice(0, 10),
      rate: period.rateAnnual.toFixed(4),
      share: period.investorSharePct.toFixed(2),
    },
    rows: preview.rows,
    unresolved: preview.unresolved.map((u) => u.investmentId),
  });
  return createHash("sha256").update(canonical).digest("hex");
}
