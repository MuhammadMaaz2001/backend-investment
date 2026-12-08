import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { AppError, ConflictError, NotFoundError, ValidationError } from "../errors/AppError";
import { balancesBefore } from "./preview";
import type { SetRoiRangeInput } from "./adminSchema";

const ZERO = new Prisma.Decimal(0);
const f2 = (d: Prisma.Decimal) => d.toFixed(2);
const FAR_FUTURE = new Date("9999-12-31T00:00:00Z");

/** One investment's returns history with its running buffer and advance: ADMIN ONLY. */
export async function getInvestmentReturns(investmentId: string) {
  const inv = await prisma.investment.findUnique({ where: { id: investmentId }, include: { package: { select: { name: true } } } });
  if (!inv) throw new NotFoundError("Investment");
  const balances = (await balancesBefore(prisma, [investmentId], FAR_FUTURE)).get(investmentId) ?? { buffer: ZERO, advance: ZERO };
  const rows = await prisma.distribution.findMany({ where: { investmentId }, include: { profitPeriod: { select: { periodStart: true, periodEnd: true } } }, orderBy: [{ profitPeriod: { periodEnd: "desc" } }] });
  return {
    investment: {
      id: inv.id,
      internalRef: inv.internalRef,
      status: inv.status,
      principal: f2(inv.principal),
      startDate: inv.startDate ? inv.startDate.toISOString().slice(0, 10) : null,
      maturityDate: inv.maturityDate ? inv.maturityDate.toISOString().slice(0, 10) : null,
      packageName: inv.package.name,
      roiMinAnnual: inv.roiMinAnnual ? f2(inv.roiMinAnnual) : null,
      roiMaxAnnual: inv.roiMaxAnnual ? f2(inv.roiMaxAnnual) : null,
    },
    balances: { buffer: f2(balances.buffer), advance: f2(balances.advance) },
    distributions: rows.map((d) => ({
      id: d.id,
      profitPeriodId: d.profitPeriodId,
      periodStart: d.profitPeriod.periodStart.toISOString().slice(0, 10),
      periodEnd: d.profitPeriod.periodEnd.toISOString().slice(0, 10),
      daysInPeriod: d.daysInPeriod,
      daysActive: d.daysActive,
      principal: f2(d.capitalBase),
      rateAnnual: d.rateAnnual.toFixed(4),
      investorSharePct: d.investorSharePct.toFixed(2),
      roiMinAnnual: f2(d.roiMinAnnual),
      roiMaxAnnual: f2(d.roiMaxAnnual),
      grossAmount: f2(d.grossAmount),
      actualInvestorShare: f2(d.actualInvestorShare),
      bricketxShare: f2(d.bricketxShare),
      floorAmount: f2(d.floorAmount),
      capAmount: f2(d.capAmount),
      creditedAmount: f2(d.creditedAmount),
      outcome: d.outcome,
      floorTopupAmount: f2(d.floorTopupAmount),
      lossCoveredAmount: f2(d.lossCoveredAmount),
      bufferAdded: f2(d.bufferAdded),
      bufferUsed: f2(d.bufferUsed),
      advanceAdded: f2(d.advanceAdded),
      advanceFloorPart: f2(d.advanceFloorPart),
      advanceLossPart: f2(d.advanceLossPart),
      advanceRepaid: f2(d.advanceRepaid),
      bufferBefore: f2(d.bufferBefore),
      bufferAfter: f2(d.bufferAfter),
      advanceBefore: f2(d.advanceBefore),
      advanceAfter: f2(d.advanceAfter),
      status: d.status,
      ledgerTransactionId: d.ledgerTransactionId,
      reversalLedgerTransactionId: d.reversalLedgerTransactionId,
      createdAt: d.createdAt.toISOString(),
    })),
  };
}

/**
 * The standing check that per-investment balances equal the per-investor ledger accounts: for every investor,
 * the current buffer and advance of their investments (each from its latest live distribution) add up to their
 * `profit_buffer` and `payout_advance` account balances. Read-only. A settled investment (maturity or early exit) counts as
 * holding none: its settlement cleared both outside a distribution.
 */
export async function checkReturnBalances() {
  const rows = await prisma.$queryRaw<{ investorId: string; perBuffer: Prisma.Decimal; ledgerBuffer: Prisma.Decimal; perAdvance: Prisma.Decimal; ledgerAdvance: Prisma.Decimal }[]>`
    WITH latest AS (
      SELECT DISTINCT ON (d.investment_id) d.investment_id, d.buffer_after, d.advance_after
      FROM distributions d JOIN profit_periods p ON p.id = d.profit_period_id
      WHERE d.status <> 'reversed'
        -- A settled investment's buffer and advance were cleared by its settlement (buffer to the company, advance recovered or written off): it holds none.
        AND NOT EXISTS (SELECT 1 FROM maturity_settlements ms WHERE ms.investment_id = d.investment_id AND ms.status = 'settled')
      ORDER BY d.investment_id, p.period_end DESC
    ),
    per_investment AS (
      SELECT i.investor_id, SUM(l.buffer_after) AS buffer, SUM(l.advance_after) AS advance
      FROM latest l JOIN investments i ON i.id = l.investment_id GROUP BY i.investor_id
    ),
    ledger AS (
      SELECT owner_id AS investor_id,
             COALESCE(SUM(balance) FILTER (WHERE account_type = 'profit_buffer'), 0) AS buffer,
             COALESCE(SUM(balance) FILTER (WHERE account_type = 'payout_advance'), 0) AS advance
      FROM ledger_accounts WHERE owner_type = 'investor' AND account_type IN ('profit_buffer', 'payout_advance') GROUP BY owner_id
    )
    SELECT COALESCE(p.investor_id, l.investor_id) AS "investorId",
           COALESCE(p.buffer, 0) AS "perBuffer", COALESCE(l.buffer, 0) AS "ledgerBuffer",
           COALESCE(p.advance, 0) AS "perAdvance", COALESCE(l.advance, 0) AS "ledgerAdvance"
    FROM per_investment p FULL JOIN ledger l ON l.investor_id = p.investor_id`;
  const mismatches = rows
    .filter((r) => !new Prisma.Decimal(r.perBuffer).equals(r.ledgerBuffer) || !new Prisma.Decimal(r.perAdvance).equals(r.ledgerAdvance))
    .map((r) => ({
      investorId: r.investorId,
      buffer: { perInvestment: f2(new Prisma.Decimal(r.perBuffer)), ledger: f2(new Prisma.Decimal(r.ledgerBuffer)) },
      advance: { perInvestment: f2(new Prisma.Decimal(r.perAdvance)), ledger: f2(new Prisma.Decimal(r.ledgerAdvance)) },
    }));
  return { investorsChecked: rows.length, consistent: mismatches.length === 0, mismatches };
}

/**
 * Supplies the ROI range of a signed investment that has none (it predates the range being frozen at signing, and
 * its package had no terms to copy). Super admin only, with a written reason and an audit entry. An investment that
 * already has a range can never be changed: the database refuses it.
 */
export async function setMissingRoiRange(actorId: string, investmentId: string, input: SetRoiRangeInput, meta: { ip?: string | null } = {}) {
  const min = new Prisma.Decimal(input.roiMin);
  const max = new Prisma.Decimal(input.roiMax);
  if (min.gt(max)) throw new ValidationError({ field: "roiMax", message: `The minimum (${min.toFixed(2)}%) cannot be above the maximum (${max.toFixed(2)}%).` });
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;
    const inv = await tx.investment.findUnique({ where: { id: investmentId } });
    if (!inv) throw new NotFoundError("Investment");
    if (inv.status === "draft") throw new AppError(409, "INVESTMENT_NOT_SIGNED", "This investment has not been signed yet: it takes its range from its package when it is signed.");
    if (inv.roiMinAnnual !== null) throw new ConflictError("This investment already has an ROI range, and a range is never changed once set.");
    const updated = await tx.investment.update({ where: { id: investmentId }, data: { roiMinAnnual: min, roiMaxAnnual: max } });
    await auditLog(tx, {
      actor: actorId,
      action: "investment_roi_range_supplied",
      entity: "investment",
      entityId: investmentId,
      details: { reason: input.reason, roiMinAnnual: min.toFixed(2), roiMaxAnnual: max.toFixed(2), investmentStatus: inv.status },
      ip: meta.ip ?? undefined,
    });
    return { investment: { id: updated.id, internalRef: updated.internalRef, roiMinAnnual: min.toFixed(2), roiMaxAnnual: max.toFixed(2) } };
  });
}
