import { Prisma } from "../generated/prisma/client";
import type { Investment, PaymentTransaction } from "../generated/prisma/client";
import { ConflictError } from "../errors/AppError";
import { postTransaction } from "../ledger/service";
import type { LedgerActors } from "../ledger/approvalActors";
import { cancelPendingRequestsInTx } from "../approvals/service";
import { evaluateFundingAndAdvance } from "../investments/activation";
import { DEPOSIT_REVERSAL_KEY, findLiveDepositReceived } from "../investments/depositKeys";
import { SYSTEM_ACTOR_ID } from "../config/constants";
import { InvestmentEventActor, transitionInvestment } from "../investments/events";
import { lockPool } from "../pools/locks";

type Db = Prisma.TransactionClient;

/** The investment statuses a funded-but-not-yet-activated deposit can be taken back off: money has
 * arrived and been posted, but nothing has been deployed. Once activated the capital is committed
 * onward and nothing here may touch it. */
export const PRE_ACTIVATION_FUNDED_STATUSES: Investment["status"][] = ["funding_received", "funding_shortfall", "pending_approval"];
export const PRE_ACTIVATION_FUNDED_STATUS_SET = new Set<Investment["status"]>(PRE_ACTIVATION_FUNDED_STATUSES);

export function appendNote(existing: string | null, addition: string): string {
  return existing ? `${existing}\n\n${addition}` : addition;
}

/** Takes the row lock every writer of an investment's funding state shares (a first deposit, a
 * top-up, a refund being raised, a manual match, an unmatch, a reversal), then reads the row back
 * under it. Always taken after the deposit's own payment_transactions row, never before, so two
 * transactions can't each hold one and wait for the other.
 *
 * Its pending activation request is locked FIRST. Deciding that request locks it and then activates
 * the investment (the framework takes a request's row before its action touches anything), and a
 * detach cancels it while holding the investment — so without this the two could each hold one and
 * wait for the other. Taking the request first gives every path the same order: request, then
 * investment. */
export async function lockInvestment(tx: Db, investmentId: string): Promise<Investment> {
  // An investment in a pool takes the pool's locks first (pools/locks.ts: the pool's request, its advisory lock, then the member), so a member's
  // path and the pool's own paths always meet in the same order. The pool is read before the row is locked; if the investment was moved into a
  // different pool in the meantime the answer is to start again, because the row lock is already held and the pool's cannot be taken after it.
  const before = await tx.$queryRaw<{ pool_id: string | null }[]>`SELECT pool_id FROM investments WHERE id = ${investmentId}::uuid`;
  const lockedPoolId = before[0]?.pool_id ?? null;
  if (lockedPoolId) await lockPool(tx, lockedPoolId);
  await tx.$queryRaw`
    SELECT id FROM approval_requests
    WHERE entity_type = 'investment' AND action = 'activate' AND entity_id = ${investmentId}::uuid AND status = 'pending'
    FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;
  const investment = await tx.investment.findUniqueOrThrow({ where: { id: investmentId } });
  if (investment.poolId && investment.poolId !== lockedPoolId) {
    throw new ConflictError("This investment was just moved into a pool. Please try again.");
  }
  return investment;
}

export type DetachMode = "bank_reversal" | "unmatch";

export interface DetachResult {
  investment: Investment;
  /** What this deposit had contributed to the investment's received amount. */
  detachedAmount: Prisma.Decimal;
  /** What the investment still holds from the deposits that stay applied; zero when none do. */
  remainingAmount: Prisma.Decimal;
  /** Activation requests this cancelled (the investment is no longer funded the way they assumed). */
  cancelledApprovals: number;
  notificationIds: string[];
}

/**
 * THE one way a deposit comes off an investment that has not activated — used by a bank reversal and
 * by an admin's unmatch, so the two can never disagree about what the ledger and the investment look
 * like afterwards. The caller holds the deposit's row lock and the investment's (lockInvestment) and
 * has decided the deposit IS applied to this investment; this
 *
 *   1. finds the funds-received posting that stands for this deposit and posts its exact opposite
 *      (`DR principal / CR pending_deposit`, keyed to the posting it reverses, so it happens once and
 *      a later re-application of the same deposit is its own, separate pair);
 *   2. cancels any pending activation request — it was raised for an amount that no longer holds;
 *   3. recomputes the amount received from the deposits that remain applied (never by assuming
 *      the investment held only this one) and re-evaluates the investment exactly as a newly arrived
 *      deposit would be: none left → `statusIfNoneRemain` (pending_funding for an unmatch,
 *      funding_reversed for a bank reversal), a gap still beyond what the company absorbs →
 *      funding_shortfall, otherwise pending_approval with a fresh activation request;
 *   4. for an unmatch, clears the deposit's settlement marker (settles_*, internal reference) so it
 *      can be matched again. A bank reversal leaves them: the deposit is finished, not free.
 *
 * It does not touch the reconciliation, the deposit's own status or any suspense hold — what the
 * deposit becomes afterwards is the caller's decision (reversed, or held in suspense again).
 * Refuses when the investment is not in a funded-before-activation status, or when its records
 * disagree (the received amount is not what its applied deposits add up to), rather than guess.
 */
export async function detachDepositFromInvestment(
  tx: Db,
  input: {
    paymentTransaction: PaymentTransaction;
    investment: Investment;
    mode: DetachMode;
    statusIfNoneRemain: "pending_funding" | "funding_reversed";
    reasonForCancelledApprovals: string;
    /** Who caused this: the admin who decided an unmatch (or the super admin, directly), or the system for a bank reversal. Recorded on the investment's events and on the cancelled activation request. */
    actor: InvestmentEventActor;
    /** Maker and checker of the booking when an approval stands behind it (an unmatch); a bank reversal has none and is shown as the system's. */
    ledgerActors?: LedgerActors;
  },
): Promise<DetachResult> {
  const { paymentTransaction, investment, mode } = input;
  if (!PRE_ACTIVATION_FUNDED_STATUS_SET.has(investment.status)) {
    throw new ConflictError(`Investment ${investment.internalRef} is not in a state where a deposit can be taken back off it.`);
  }

  const live = await findLiveDepositReceived(tx, investment.id, paymentTransaction.id);
  if (!live) {
    throw new ConflictError(`This deposit has no recorded payment against investment ${investment.internalRef}, so there is nothing to take back.`);
  }
  const detachedAmount = live.amount;

  const others = await tx.paymentTransaction.findMany({
    where: { direction: "inbound", settlesType: "investment", settlesId: investment.id, status: "completed", id: { not: paymentTransaction.id } },
    select: { amount: true },
  });
  const remainingAmount = others.reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));
  const held = investment.amountReceived ?? new Prisma.Decimal(0);
  if (!held.minus(detachedAmount).equals(remainingAmount)) {
    throw new ConflictError(
      `Investment ${investment.internalRef}'s received amount ($${held.toFixed(2)}) does not match its recorded deposits, so this deposit cannot be taken back safely. Please check its records.`,
    );
  }

  await postTransaction(tx, {
    idempotencyKey: DEPOSIT_REVERSAL_KEY(live.ledgerTransactionId),
    type: "deposit_reversed",
    ...input.ledgerActors,
    sourceType: "investment",
    sourceId: investment.id,
    reference: investment.internalRef,
    remarks:
      mode === "bank_reversal"
        ? `A deposit of $${detachedAmount.toFixed(2)} ${investment.currency} for investment ${investment.internalRef} was reversed by the bank before activation — reversing its funds-received entry.`
        : `A deposit of $${detachedAmount.toFixed(2)} ${investment.currency} was taken back off investment ${investment.internalRef} by an administrator before activation — reversing its funds-received entry.`,
    postings: [
      { ownerType: "investor", ownerId: investment.investorId, accountType: "pending_deposit", direction: "credit", amount: detachedAmount },
      { ownerType: "investor", ownerId: investment.investorId, accountType: "principal", direction: "debit", amount: detachedAmount },
    ],
  });

  const cancelledApprovals = await cancelPendingRequestsInTx(
    tx,
    { entityType: "investment", action: "activate", entityId: investment.id },
    input.reasonForCancelledApprovals,
    input.actor.id ?? SYSTEM_ACTOR_ID,
  );

  if (mode === "unmatch") {
    await tx.paymentTransaction.update({ where: { id: paymentTransaction.id }, data: { settlesType: null, settlesId: null, internalRef: null } });
  }

  let notificationIds: string[] = [];
  let updated: Investment;
  if (remainingAmount.isZero()) {
    const moved = await transitionInvestment(tx, {
      investmentId: investment.id,
      from: PRE_ACTIVATION_FUNDED_STATUSES,
      to: input.statusIfNoneRemain,
      type: mode === "unmatch" ? "deposit_taken_back" : "deposit_reversed",
      actor: input.actor,
      data: { amountReceived: null },
      metadata: { depositAmount: detachedAmount.toFixed(2) },
    });
    if (!moved.changed) throw new ConflictError(`Investment ${investment.internalRef} is no longer in a state where a deposit can be taken back off it.`);
    updated = await tx.investment.findUniqueOrThrow({ where: { id: investment.id } });
  } else {
    await tx.investment.update({ where: { id: investment.id }, data: { amountReceived: remainingAmount } });
    const fresh = await tx.investment.findUniqueOrThrow({ where: { id: investment.id } });
    // The same evaluation a newly arrived deposit gets: a gap beyond the absorption limit is a
    // funding shortfall (finance told, the investor not — they already know their money arrived),
    // anything else needs an activation approval for the amount that now stands.
    const outcome = await evaluateFundingAndAdvance(tx, fresh, SYSTEM_ACTOR_ID, ["system"], { ip: null, userAgent: `deposit-${mode}` }, { notifyInvestorWhenBlocked: false, eventActor: input.actor });
    updated = outcome.investment;
    notificationIds = outcome.notificationIds;
  }

  return { investment: updated, detachedAmount, remainingAmount, cancelledApprovals, notificationIds };
}
