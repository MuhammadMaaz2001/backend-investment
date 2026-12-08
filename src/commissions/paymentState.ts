import { Prisma } from "../generated/prisma/client";
import type { CommissionEventType, CommissionPayment, CommissionStatus } from "../generated/prisma/client";
import type { InvestmentEventActor } from "../investments/events";
import { NotFoundError } from "../errors/AppError";
import { recordCommissionEvent } from "./events";

/**
 * Shared bookkeeping between a commission and the payment that carries it. A commission's status follows its payment:
 *   payment scheduled / held     commissions `accrued`, attached to the payment
 *   payment pending_approval     commissions `pending_approval`
 *   payment approved / sent / failed   commissions `approved`
 *   payment paid / settled_by_offset   commissions `paid`
 *   payment cancelled            commissions detached (payment_id cleared), `accrued`
 * Every status change leaves a commission event, in the same transaction.
 */

type Tx = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);

/** Payments whose offset is spoken for: raised, approved, in flight or failed and waiting to be retried. Settled ones have already been recorded as offsets. */
export const OFFSET_RESERVING_STATUSES = ["pending_approval", "approved", "sent", "failed"] as const;

/** What the agent owes and has not yet paid back, whether or not a payment has claimed it. */
export async function openDebtBalance(tx: Tx, agentId: string): Promise<Prisma.Decimal> {
  const debts = await tx.commissionDebt.findMany({ where: { agentId, status: "open" }, select: { amount: true, recoveredAmount: true } });
  return debts.reduce((t, d) => t.plus(d.amount).minus(d.recoveredAmount), ZERO);
}

export const COMMISSION_PAYMENT_LIVE_STATUSES = ["scheduled", "held", "pending_approval", "approved", "sent", "failed"] as const;

/** Moves every non-clawed-back commission of a payment from one of `from` to `to` (with an event each). Returns how many moved. */
export async function setCommissionStatuses(
  tx: Tx,
  paymentId: string,
  input: { from: CommissionStatus[]; to: CommissionStatus; event: CommissionEventType; actor: InvestmentEventActor; extra?: Prisma.CommissionUncheckedUpdateInput; metadata?: Prisma.InputJsonObject },
): Promise<number> {
  const rows = await tx.commission.findMany({ where: { paymentId, status: { in: input.from } }, select: { id: true, status: true }, orderBy: { id: "asc" } });
  const now = new Date();
  for (const row of rows) {
    await tx.commission.update({ where: { id: row.id }, data: { status: input.to, updatedAt: now, ...(input.extra ?? {}) } });
    await recordCommissionEvent(tx, { commissionId: row.id, type: input.event, from: row.status, to: input.to, actor: input.actor, metadata: { paymentId, ...(input.metadata ?? {}) } });
  }
  return rows.length;
}

/** The commissions that still count toward a payment (a clawed-back one no longer does). */
export async function liveCommissionTotal(tx: Tx, paymentId: string): Promise<{ total: Prisma.Decimal; count: number }> {
  const agg = await tx.commission.aggregate({ where: { paymentId, status: { not: "clawed_back" } }, _sum: { amount: true }, _count: { _all: true } });
  return { total: agg._sum.amount ?? ZERO, count: agg._count._all };
}

/** What the payment's settlement has already recovered from the agent's debts (kept even if the bank later returns the money). */
export async function recordedOffsets(tx: Tx, paymentId: string): Promise<Prisma.Decimal> {
  const agg = await tx.commissionDebtOffset.aggregate({ where: { paymentId }, _sum: { amount: true } });
  return agg._sum.amount ?? ZERO;
}

/** Offsets that live payments have claimed but not yet recorded: what is still spoken for. */
export async function reservedOffsets(tx: Tx, agentId: string, excludePaymentId?: string): Promise<Prisma.Decimal> {
  const rows = await tx.commissionPayment.findMany({
    where: { agentId, status: { in: [...OFFSET_RESERVING_STATUSES] }, ...(excludePaymentId ? { id: { not: excludePaymentId } } : {}) },
    select: { offsetAmount: true, debtOffsets: { select: { amount: true } } },
  });
  return rows.reduce((t, r) => t.plus(Prisma.Decimal.max(ZERO, r.offsetAmount.minus(r.debtOffsets.reduce((s, o) => s.plus(o.amount), ZERO)))), ZERO);
}

/** What the agent still owes and that no other live payment has already claimed as its offset. */
export async function availableForOffset(tx: Tx, agentId: string, excludePaymentId?: string): Promise<Prisma.Decimal> {
  const available = (await openDebtBalance(tx, agentId)).minus(await reservedOffsets(tx, agentId, excludePaymentId));
  return available.gt(0) ? available : ZERO;
}

/** The amounts a payment of `total` commission should carry: what is already recovered stays, and up to `available` more is taken off. */
export function paymentAmounts(total: Prisma.Decimal, recorded: Prisma.Decimal, available: Prisma.Decimal, allowNewOffset: boolean) {
  const room = Prisma.Decimal.max(ZERO, total.minus(recorded));
  const extra = allowNewOffset ? Prisma.Decimal.min(Prisma.Decimal.max(ZERO, available), room) : ZERO;
  const offset = recorded.plus(extra);
  const gross = total.minus(offset);
  return { commissionAmount: total, offsetAmount: offset, grossAmount: gross, taxWithheld: ZERO, netAmount: gross };
}

export type PaymentRow = CommissionPayment;

export async function lockPayment(tx: Tx, id: string): Promise<CommissionPayment> {
  await tx.$queryRaw`SELECT id FROM commission_payments WHERE id = ${id}::uuid FOR UPDATE`;
  const payment = await tx.commissionPayment.findUnique({ where: { id } });
  if (!payment) throw new NotFoundError("Commission payment");
  return payment;
}
