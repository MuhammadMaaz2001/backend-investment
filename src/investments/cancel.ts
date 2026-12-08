import { prisma } from "../lib/prisma";
import { auditLog, AuditContext } from "../lib/auditLog";
import { AppError } from "../errors/AppError";
import type { Investment, Prisma } from "../generated/prisma/client";
import { resolveOwnInvestorProfile } from "../investors/service";
import { lockInvestment } from "../payments/detach";
import { investorEventActor, transitionInvestment } from "./events";
import { findOwnInvestmentOrThrow, shapeInvestment } from "./service";

// ==========================================================
// The investor cancels their own unfinished draft. Nothing has been signed and no money has moved, so this
// is a status change and an audit entry only: no ledger booking, no notice. The row is kept (status
// `cancelled`), which also frees the one-draft-per-package slot for a fresh start.
//
// - Only a plain draft: not a reinvestment (its terms were agreed with us and a maturity request points
//   at it), not in a pool, no payment declared or received, no deposit tied to it. Anything else 409s
//   with a reason the investor can act on.
// - An unfinished signing envelope is left as it is: signing already refuses anything but a draft.
// - Idempotent: a draft this investor already cancelled answers 200 with the same investment; one
//   cancelled any other way (a refund, an account closure) is a 409.
// - Checked under the investment's row lock (`lockInvestment`), the same lock a matching deposit takes.
// ==========================================================

const NOT_CANCELLABLE = "INVESTMENT_NOT_CANCELLABLE";

export async function cancelDraftInvestment(audit: AuditContext, investmentId: string) {
  const investor = await resolveOwnInvestorProfile(audit.actorId);
  // 404 for an id that is not the caller's, before anything is locked.
  await findOwnInvestmentOrThrow(investor.id, investmentId);

  await prisma.$transaction(async (tx) => {
    const investment = await lockInvestment(tx, investmentId);
    if (investment.status === "cancelled" && (await cancelledByInvestor(tx, investment.id))) return;
    const deposits = await tx.reconciliation.count({ where: { investmentId: investment.id } });
    assertCancellable(investment, deposits);

    await transitionInvestment(tx, {
      investmentId: investment.id,
      from: ["draft"],
      to: "cancelled",
      type: "cancelled_by_investor",
      actor: investorEventActor(audit.actorId),
    });
    await auditLog(tx, { actor: audit.actorId, action: "investment_cancelled_by_investor", entity: "investment", entityId: investment.id, details: { investorId: investor.id }, ip: audit.ip });
  });

  return { investment: shapeInvestment(await findOwnInvestmentOrThrow(investor.id, investmentId)) };
}

async function cancelledByInvestor(tx: Prisma.TransactionClient, investmentId: string): Promise<boolean> {
  const event = await tx.investmentEvent.findFirst({ where: { investmentId, type: "cancelled_by_investor" }, select: { id: true } });
  return event !== null;
}

function assertCancellable(investment: Investment, deposits: number): void {
  const refuse = (message: string) => new AppError(409, NOT_CANCELLABLE, message);
  if (investment.status === "cancelled") throw refuse("This investment has already been cancelled.");
  if (investment.status !== "draft") throw refuse("This investment has been signed, so it can no longer be cancelled here. If you need to stop it, please contact us.");
  if (investment.reinvestedFromInvestmentId) throw refuse("This reinvestment was agreed with you in advance, so it cannot be cancelled here. If you have changed your mind, please contact us.");
  if (investment.poolId) throw refuse("This investment is part of a pool, so it cannot be cancelled here. Please contact us.");
  if (investment.paymentSentAt || investment.topUpSentAt || investment.amountReceived !== null || deposits > 0) {
    throw refuse("We have a payment on record for this investment, so it cannot be cancelled here. Please contact us.");
  }
}
