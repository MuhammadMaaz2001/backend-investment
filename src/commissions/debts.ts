import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { PLATFORM_CURRENCY } from "../config/constants";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors/AppError";
import { SYSTEM_EVENT_ACTOR } from "../investments/events";
import { authoriseDirectAction, sendDirectActionAlert } from "../approvals/directAction";
import { recordCommissionEvent } from "./events";
import { reservedOffsets } from "./paymentState";
import type { WriteOffInput } from "./schema";

/**
 * What an agent owes back: a commission that had already been PAID when the investment early-exited inside the clawback period
 * (commissions/clawback.ts). It is not a ledger balance - the ledger has no receivable - so it is recovered the only way that
 * needs none: by paying the agent less. A later payment takes it off (the payment's `offset_amount`), the ledger entry that settles that
 * payment clears the full commission and puts the withheld part back into the company's share, and `commission_debt_offsets` (append-only)
 * records which debt each payment recovered. What cannot be taken off stays owed; only the super admin writes it off, with a reason.
 */

type Tx = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);

/**
 * Records that a settled payment recovered `amount` of the agent's debts, oldest first (the caller holds the payment's row lock). Already
 * recorded offsets of this payment are not repeated, so settling the same payment twice records it once. Returns what was recovered NOW.
 */
export async function recordOffsetsInTx(tx: Tx, input: { paymentId: string; agentId: string; amount: Prisma.Decimal }): Promise<Prisma.Decimal> {
  const already = await tx.commissionDebtOffset.aggregate({ where: { paymentId: input.paymentId }, _sum: { amount: true } });
  let remaining = input.amount.minus(already._sum.amount ?? ZERO);
  if (remaining.lte(0)) return ZERO;
  const now = new Date();
  let recovered = ZERO;
  const debts = await tx.commissionDebt.findMany({ where: { agentId: input.agentId, status: "open" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  for (const debt of debts) {
    if (remaining.lte(0)) break;
    const outstanding = debt.amount.minus(debt.recoveredAmount);
    const take = Prisma.Decimal.min(outstanding, remaining);
    if (take.lte(0)) continue;
    await tx.commissionDebtOffset.create({ data: { debtId: debt.id, paymentId: input.paymentId, amount: take, createdAt: now } });
    const nowRecovered = debt.recoveredAmount.plus(take);
    const done = nowRecovered.equals(debt.amount);
    await tx.commissionDebt.update({ where: { id: debt.id }, data: { recoveredAmount: nowRecovered, status: done ? "recovered" : "open", updatedAt: now } });
    await recordCommissionEvent(tx, { commissionId: debt.commissionId, type: "debt_recovered", actor: SYSTEM_EVENT_ACTOR, metadata: { paymentId: input.paymentId, amount: take.toFixed(2), settled: done } });
    remaining = remaining.minus(take);
    recovered = recovered.plus(take);
  }
  return recovered;
}

/**
 * The super admin writes off what is still owed on a debt, with a reason. Nothing is posted: the ledger never held it. It is the super admin acting
 * alone with nobody to approve it, so it is held to the same protection as their direct money actions (approvals/directAction.ts): over HTTP the request
 * must carry a fresh authenticator code (checked before anything is read or written, and spent), and once it has committed the security alert is emailed
 * (action, reference, amount, time, address - no bank detail). There is no daily ceiling: nothing moves, so no amount is counted against one.
 */
export async function writeOffDebt(actor: { id: string; roles: string[] }, debtId: string, input: WriteOffInput, meta: { ip?: string | null } = {}) {
  if (!actor.roles.includes("super_admin")) throw new ForbiddenError("Only the super admin can write off what an agent owes");
  const authorisation = await authoriseDirectAction(actor.id, null);
  const written = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM commission_debts WHERE id = ${debtId}::uuid FOR UPDATE`;
    const debt = await tx.commissionDebt.findUnique({ where: { id: debtId } });
    if (!debt) throw new NotFoundError("Debt");
    if (debt.status !== "open") throw new ConflictError(debt.status === "written_off" ? "This debt has already been written off." : "This debt has already been recovered in full.");
    // What a payment already reserved as its offset has not been recorded yet: writing the debt off now would let that payment settle against nothing.
    const reserved = await reservedOffsets(tx, debt.agentId);
    if (reserved.gt(0)) throw new ConflictError("A commission payment that takes this off is in progress. Write it off once that payment is settled or cancelled.");
    const outstanding = debt.amount.minus(debt.recoveredAmount);
    const now = new Date();
    await tx.commissionDebt.update({ where: { id: debt.id }, data: { status: "written_off", writtenOffBy: actor.id, writtenOffReason: input.reason, updatedAt: now } });
    await recordCommissionEvent(tx, { commissionId: debt.commissionId, type: "debt_written_off", actor: { kind: "admin", id: actor.id }, metadata: { outstanding: outstanding.toFixed(2) } });
    await auditLog(tx, { actor: actor.id, action: "commission_debt_written_off", entity: "commission_debt", entityId: debt.id, details: { agentId: debt.agentId, commissionId: debt.commissionId, outstanding: outstanding.toFixed(2), reason: input.reason }, ip: meta.ip ?? undefined });
    return { debtId: debt.id, outstanding };
  });
  // Only when a person was really asked for a code (an HTTP request); after the write-off has committed, and never able to undo it.
  if (authorisation) {
    await sendDirectActionAlert({ actorId: actor.id, entityType: "commission_debt", action: "write_off", entityRef: written.debtId, amount: written.outstanding.toFixed(2), currency: PLATFORM_CURRENCY, ip: authorisation.ip, at: new Date() });
  }
}
