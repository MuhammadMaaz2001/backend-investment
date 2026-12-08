import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { CommissionAssessmentOutcome, Investment } from "../generated/prisma/client";
import { PLATFORM_CURRENCY, PLATFORM_LEDGER_OWNER_ID } from "../config/constants";
import { auditLog } from "../lib/auditLog";
import { postTransaction } from "../ledger/service";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { notify, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { approvalDeciderActor } from "../investments/events";
import { addDaysUtc, addMonthsUtc, isoDay } from "./dates";
import { recordCommissionEvent } from "./events";
import { getCommissionSettings } from "./settings";
import { tierFor } from "./tiers";
import { BRAND } from "../config/brand";

/**
 * Commission assessment and accrual: the one place a commission is decided, called from `completeActivation` (investments/activation.ts)
 * so it commits atomically with the activation, for every way an investment can activate (a funded one, a pool member, a reinvestment).
 *
 * Every activated investment that carries an agent (frozen at commit) is ASSESSED exactly once, and the assessment is kept
 * (commission_assessments, append-only) so any figure can be explained afterwards:
 *   - the investor's RUNNING TOTAL under this agent before and after it: the capital of their earlier assessed investments under the
 *     agent, less any investment that EARLY-EXITED INSIDE ITS CLAWBACK PERIOD (whether or not it earned a commission: its capital
 *     was not really kept with us). An early exit after the period stays in the total. Earlier commissions are never re-rated.
 *   - the outcome: `commission`, or why none: `below_floor` (the total after this investment has not reached the floor, or no tier
 *     starts at or below it), `agent_lapsed` (the agent was lapsed when this activated: nothing accrues, and it is never caught up
 *     later; the capital still counts toward the total), `reinvestment` (a matured investment's principal put back in: no commission,
 *     and it does not count toward the total again).
 *   - a commission is rate x THIS investment's capital only, the rate of the tier the total after it reaches (no catch-up).
 * A deactivated agent's commission accrues all the same (payment is held until they are active again).
 */

type Tx = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);
const cents = (d: Prisma.Decimal) => d.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

interface AssessmentRules {
  floorAmount: string;
  tier: { id: string; minAmount: string; maxAmount: string | null; rate: string } | null;
  clawbackMonths: number;
  clawbackUntil: string;
  payableFrom: string;
  agentLapsed: boolean;
  reason: string | null;
}

/**
 * The investor's running total under the agent as it stands now: the capital of every assessed investment that counts, less those that
 * early-exited inside the clawback period that was fixed when they were assessed. An early exit is recognised by the signed maturity
 * date having been kept (`original_maturity_date`) and the date it moved to (`maturity_date`, the exit date) falling on or before the
 * assessment's `clawbackUntil`.
 */
export async function runningTotalUnderAgent(tx: Tx, agentId: string, investorId: string): Promise<{ total: Prisma.Decimal; removed: Prisma.Decimal }> {
  const prior = await tx.commissionAssessment.findMany({
    where: { agentId, investorId, countsTowardTotal: true },
    select: { baseAmount: true, rules: true, investment: { select: { originalMaturityDate: true, maturityDate: true } } },
  });
  let total = ZERO;
  let removed = ZERO;
  for (const p of prior) {
    const until = (p.rules as Partial<AssessmentRules> | null)?.clawbackUntil;
    const exitedEarlyInsidePeriod = p.investment.originalMaturityDate !== null && p.investment.maturityDate !== null && until !== undefined && isoDay(p.investment.maturityDate) <= until;
    if (exitedEarlyInsidePeriod) removed = removed.plus(p.baseAmount);
    else total = total.plus(p.baseAmount);
  }
  return { total, removed };
}

export async function assessAndAccrueInTx(
  tx: Tx,
  input: { investment: Investment; deployedPrincipal: Prisma.Decimal; startDate: Date; requestId: string; notificationIds: string[] },
): Promise<void> {
  const { investment, startDate } = input;
  if (!investment.agentId) return;
  if (await tx.commissionAssessment.findUnique({ where: { investmentId: investment.id }, select: { id: true } })) return;
  const base = input.deployedPrincipal;
  if (base.lte(0)) return;

  // The agent's row serialises assessments under one agent, so two activations of one investor's investments cannot each read the same running total.
  await tx.$queryRaw`SELECT id FROM agent_profiles WHERE id = ${investment.agentId}::uuid FOR UPDATE`;
  const agent = await tx.agentProfile.findUniqueOrThrow({ where: { id: investment.agentId }, select: { id: true, agentCode: true, userId: true, lapsedAt: true } });
  const settings = await getCommissionSettings(tx);
  const now = new Date();
  const clawbackUntil = addMonthsUtc(startDate, settings.clawbackPeriodMonths);
  const payableFrom = addDaysUtc(startDate, settings.payableAfterDays);
  const actor = await approvalDeciderActor(tx, input.requestId);

  const isReinvestment = investment.reinvestedFromInvestmentId !== null;
  const { total: before } = await runningTotalUnderAgent(tx, agent.id, investment.investorId);
  const counts = !isReinvestment;
  const after = counts ? before.plus(base) : before;

  let outcome: CommissionAssessmentOutcome;
  let reason: string | null = null;
  let tier = null as Awaited<ReturnType<typeof tierFor>>;
  let amount = ZERO;
  if (isReinvestment) {
    outcome = "reinvestment";
    reason = "A reinvestment of matured principal earns no commission and does not count toward the investor's total again.";
  } else if (agent.lapsedAt !== null) {
    outcome = "agent_lapsed";
    reason = "The agent was lapsed when this investment was activated, so no commission is recorded and none is added later.";
  } else if (after.lt(settings.floorAmount)) {
    outcome = "below_floor";
    reason = "The investor's total under this agent, with this investment, has not reached the commission floor.";
  } else {
    tier = await tierFor(tx, after);
    if (!tier) {
      outcome = "below_floor";
      reason = "No commission tier starts at or below the investor's total under this agent.";
    } else {
      amount = cents(base.mul(tier.rate).div(100));
      if (amount.lte(0)) {
        outcome = "below_floor";
        reason = "The commission works out to less than one cent.";
      } else {
        outcome = "commission";
      }
    }
  }

  const rules: AssessmentRules = {
    floorAmount: settings.floorAmount.toFixed(2),
    tier: tier ? { id: tier.id, minAmount: tier.minAmount.toFixed(2), maxAmount: tier.maxAmount ? tier.maxAmount.toFixed(2) : null, rate: tier.rate.toFixed(2) } : null,
    clawbackMonths: settings.clawbackPeriodMonths,
    clawbackUntil: isoDay(clawbackUntil),
    payableFrom: isoDay(payableFrom),
    agentLapsed: agent.lapsedAt !== null,
    reason,
  };
  const assessment = await tx.commissionAssessment.create({
    data: {
      investmentId: investment.id,
      agentId: agent.id,
      investorId: investment.investorId,
      outcome,
      baseAmount: base,
      countsTowardTotal: counts,
      runningTotalBefore: before,
      runningTotalAfter: after,
      floorAmount: settings.floorAmount,
      rules: rules as unknown as Prisma.InputJsonObject,
      assessedAt: now,
    },
  });

  if (outcome !== "commission" || !tier) {
    await auditLog(tx, { actor: actor.id ?? investment.investorId, action: "commission_assessed", entity: "investment", entityId: investment.id, details: { assessmentId: assessment.id, outcome, base: base.toFixed(2), runningTotalAfter: after.toFixed(2) } });
    return;
  }

  // The accrual posting is made first, with the commission's id decided up front, because what a commission was earned on cannot be edited
  // afterwards (a trigger), including which posting recorded it.
  const commissionId = randomUUID();
  const shareBefore = await tx.ledgerAccount.findFirst({ where: { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_share", currency: PLATFORM_CURRENCY }, select: { balance: true } });
  const posted = await postTransaction(tx, {
    idempotencyKey: `commission_accrual:${investment.id}`,
    type: "commission_accrual",
    // Made inside the activation's approval, so booked under it like the rest of the activation.
    ...(await approvalLedgerActors(tx, input.requestId)),
    sourceType: "commission",
    sourceId: commissionId,
    reference: investment.internalRef,
    remarks: `Commission of ${PLATFORM_CURRENCY} ${amount.toFixed(2)} recorded for investment ${investment.internalRef}: the ${tier.rate.toFixed(2)}% tier the investor's total under agent ${agent.agentCode} reached, on this investment's ${PLATFORM_CURRENCY} ${base.toFixed(2)}. It comes out of ${BRAND.company}'s share and is owed to the agent.`,
    postings: [
      { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_share", direction: "debit", amount },
      { ownerType: "agent", ownerId: agent.id, accountType: "commission_payable", direction: "credit", amount },
    ],
  });
  const commission = await tx.commission.create({
    data: {
      id: commissionId,
      agentId: agent.id,
      investmentId: investment.id,
      investorId: investment.investorId,
      assessmentId: assessment.id,
      tierId: tier.id,
      rate: tier.rate,
      baseAmount: base,
      tierMinAmount: tier.minAmount,
      tierMaxAmount: tier.maxAmount,
      amount,
      status: "accrued",
      payableFrom,
      clawbackUntil,
      ledgerTransactionId: posted.transaction.id,
      createdAt: now,
      updatedAt: now,
    },
  });
  await recordCommissionEvent(tx, { commissionId: commission.id, type: "accrued", to: "accrued", actor, metadata: { investmentId: investment.id, assessmentId: assessment.id, rate: tier.rate.toFixed(2), amount: amount.toFixed(2) } });
  await auditLog(tx, {
    actor: actor.id ?? investment.investorId,
    action: "commission_accrued",
    entity: "commission",
    entityId: commission.id,
    details: { investmentId: investment.id, assessmentId: assessment.id, base: base.toFixed(2), rate: tier.rate.toFixed(2), amount: amount.toFixed(2), runningTotalAfter: after.toFixed(2) },
  });
  await notify(tx, { type: "agent.commission_recorded", userId: agent.userId, payload: { commissionId: commission.id } });

  // The company's share is expected to go below zero before profit exists to cover a commission: finance is told the first time it does.
  const shareAfter = (shareBefore?.balance ?? ZERO).minus(amount);
  if ((shareBefore?.balance ?? ZERO).gte(0) && shareAfter.lt(0)) {
    input.notificationIds.push(...(await notifyMany(tx, { type: "commissions.share_negative", userIds: await getPaymentsAdminRecipientUserIds(tx) })).notificationIds);
  }
}
