import { Prisma } from "../generated/prisma/client";
import type { MaturityRequest } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { ConflictError, NotFoundError, ValidationError } from "../errors/AppError";
import { resolveOwnInvestorProfile } from "../investors/service";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import { MATURITY_ADMIN_ROLES, MATURITY_MIN_REINVEST_USD } from "../config/constants";
import { checkReinvestTerms } from "./reinvestTerms";
import { settlementBalance } from "../withdrawals/availability";
import { hasRaisedWithdrawal } from "./requestOutcome";
import { currentReturnFigures, settleRejectedSettlements, settlementProgress } from "./settlement";
import { maturityKindOf } from "./kind";
import { investorHoldMessage } from "../lib/investorHoldReason";
import type { MaturityRequestInput } from "./schema";

/**
 * The investor's side of maturity (Slice 5). Ownership-scoped: the investment is found through the signed-in investor, so someone else's id
 * is a 404. The investor never sees the buffer, an advance, a deduction or its reason: only the amount due, once the investment is settled.
 */

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const OPEN_STATUSES = ["requested", "plan_confirmed", "reinvestment_committed"] as const;

type RequestWithPackage = MaturityRequest & { requestedPackage: { id: string; name: string } | null; planPackage: { id: string; name: string } | null };
export const REQUEST_INCLUDE = { requestedPackage: { select: { id: true, name: true } }, planPackage: { select: { id: true, name: true } } } as const;

export function optionOf(r: Pick<MaturityRequest, "requestedPackageId" | "requestedReinvestAmount">): "withdraw" | "reinvest" | "partial" {
  return !r.requestedPackageId ? "withdraw" : r.requestedReinvestAmount ? "partial" : "reinvest";
}

/** What the investor is shown of a request: what they asked for and where it stands, never an administrator's note. */
export function requestView(r: RequestWithPackage) {
  return {
    id: r.id,
    status: r.status,
    option: optionOf(r),
    package: r.requestedPackage,
    reinvestAmount: r.requestedReinvestAmount?.toFixed(2) ?? null,
    chosenTenureYears: r.requestedTenureYears,
    payoutFrequency: r.requestedPayoutFrequency,
    note: r.investorNote,
    plan: r.planPackage && r.planAmount && r.planPayoutFrequency ? { package: r.planPackage, amount: r.planAmount.toFixed(2), chosenTenureYears: r.planTenureYears, payoutFrequency: r.planPayoutFrequency } : null,
    reinvestmentInvestmentId: r.reinvestmentInvestmentId,
    createdAt: r.createdAt.toISOString(),
  };
}

async function ownInvestment(userId: string, investmentId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const investment = await prisma.investment.findFirst({ where: { id: investmentId, investorId: investor.id }, include: { package: { select: { name: true } } } });
  // 404, not 403, and the same for an investment with no maturity (a draft, say): nothing to tell apart.
  if (!investment || !["active", "matured", "withdrawn"].includes(investment.status) || !investment.maturityDate) throw new NotFoundError("Investment");
  return { investor, investment };
}

/** A held or failed withdrawal reads like one still being prepared. The only thing said about a hold is the plain text a person picked for it (`holdMessage`); never a note or an internal reason. */
function withdrawalState(status: string): "being_prepared" | "on_its_way" | "paid" {
  return status === "paid" ? "paid" : status === "sent" ? "on_its_way" : "being_prepared";
}

/** The investor may ask what to do once we have sent the maturity notice, or the investment has matured. */
function canRequestNow(status: string, noticeSentAt: Date | null): boolean {
  return (status === "active" && noticeSentAt !== null) || status === "matured";
}

export async function getOwnMaturity(userId: string, investmentId: string) {
  await settleRejectedSettlements();
  const { investment } = await ownInvestment(userId, investmentId);
  const settled = await prisma.maturitySettlement.findFirst({ where: { investmentId, status: "settled" }, select: { id: true, investmentId: true, amountDue: true } });
  const latest = await prisma.maturityRequest.findFirst({ where: { investmentId }, orderBy: { createdAt: "desc" }, include: REQUEST_INCLUDE });
  const open = latest && (OPEN_STATUSES as readonly string[]).includes(latest.status);
  // Nothing left to ask about once all of it has been paid out or set aside for a reinvestment.
  const nothingLeft = settled ? (await settlementBalance(prisma, settled)).remaining.lte(0) : false;
  const withdrawal = await prisma.withdrawal.findFirst({ where: { investmentId, status: { in: ["pending_approval", "approved", "sent", "failed", "held", "paid"] } }, orderBy: { createdAt: "desc" }, select: { status: true, amount: true, heldInvestorReason: true } });

  // An approved early exit is "matured" in the books but still waiting for its last profit period: the investor is told only that it is approved, what
  // they are due and the date after which it is released, never why it waits.
  const pending = investment.status === "matured" && !settled ? await prisma.maturitySettlement.findFirst({ where: { investmentId, status: "pending_approval", kind: "early_exit" } }) : null;
  const progress = pending ? await settlementProgress(pending) : null;
  const exitApproved = progress !== null && (progress.phase === "awaiting_profit_period" || progress.phase === "completing");
  // The figure on an approved early exit is provisional until its last profit period is in: that period can still change the advance the deduction is capped at. Which
  // of those exits actually carry a deduction is not told, so every exit still waiting is an estimate (the flag would otherwise say whether there is one). When nothing is
  // left to wait for it is worked out the way the settlement will work it out, so it never reads as final while it could still differ.
  const waitingForPeriod = progress?.phase === "awaiting_profit_period";
  let exitAmountDue: Prisma.Decimal | null = null;
  if (pending && exitApproved) {
    if (waitingForPeriod) exitAmountDue = pending.amountDue;
    else {
      const figures = await currentReturnFigures(prisma, investmentId);
      const deducted = pending.advanceDeducted.gt(figures.advance) ? figures.advance : pending.advanceDeducted;
      exitAmountDue = investment.principal.minus(deducted).minus(pending.exitDeductionsTotal);
    }
  }
  const state = investment.status === "withdrawn" ? "closed" : investment.status === "matured" ? (settled ? "settled" : exitApproved ? "exit_approved" : "matured") : investment.maturityNoticeSentAt ? "notice_sent" : "running";
  return {
    maturity: {
      investmentId,
      internalRef: investment.internalRef,
      packageName: investment.package.name,
      state: state as "running" | "notice_sent" | "matured" | "exit_approved" | "settled" | "closed",
      maturityKind: maturityKindOf(investment),
      releasedAfter: exitApproved ? progress!.waiting?.periodEnd ?? null : null,
      maturityDate: isoDay(investment.maturityDate!),
      noticeSentAt: investment.maturityNoticeSentAt?.toISOString() ?? null,
      amountDue: settled ? settled.amountDue.toFixed(2) : exitAmountDue ? exitAmountDue.toFixed(2) : null,
      amountDueIsEstimate: !settled && waitingForPeriod,
      canRequest: canRequestNow(investment.status, investment.maturityNoticeSentAt) && !open && !nothingLeft,
      minimumReinvestment: new Prisma.Decimal(MATURITY_MIN_REINVEST_USD).toFixed(2),
      request: latest ? requestView(latest) : null,
      withdrawal: withdrawal ? { state: withdrawalState(withdrawal.status), amount: withdrawal.amount.toFixed(2), holdMessage: investorHoldMessage(withdrawal) } : null,
    },
  };
}

export async function requestMaturityOption(userId: string, investmentId: string, input: MaturityRequestInput, meta: { ip?: string | null } = {}) {
  const { investor, investment } = await ownInvestment(userId, investmentId);
  if (!canRequestNow(investment.status, investment.maturityNoticeSentAt)) {
    throw new ConflictError("You can tell us what you would like to do once we have sent you this investment's maturity notice, or it has matured.");
  }

  const existing = await prisma.maturityRequest.findFirst({ where: { investmentId, status: { in: [...OPEN_STATUSES] } }, include: REQUEST_INCLUDE });
  if (existing) return { request: requestView(existing), alreadyOpen: true, created: false };

  if (input.option === "withdraw" && input.reinvest) {
    throw new ValidationError({ field: "reinvest", message: "Leave the reinvestment details out when you are withdrawing everything." });
  }
  if (input.option !== "withdraw" && !input.reinvest) {
    throw new ValidationError({ field: "reinvest", message: "Say which package you would like to reinvest in." });
  }
  // Before settlement the most that can be reinvested is the principal; after it, the amount due.
  const settled = await prisma.maturitySettlement.findFirst({ where: { investmentId, status: "settled" }, select: { id: true, investmentId: true, amountDue: true } });
  if (settled && (await settlementBalance(prisma, settled)).remaining.lte(0)) {
    throw new ConflictError("Everything from this investment has already been paid out or set aside, so there is nothing left to ask about.");
  }
  if (input.reinvest) {
    await checkReinvestTerms(
      prisma,
      {
        packageId: input.reinvest.packageId,
        amount: input.reinvest.amount ? new Prisma.Decimal(input.reinvest.amount) : null,
        chosenTenureYears: input.reinvest.chosenTenureYears ?? null,
        payoutFrequency: input.reinvest.payoutFrequency,
      },
      { available: settled?.amountDue ?? investment.principal, partial: input.option === "partial" },
    );
  }

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;
      const now = new Date();
      const created = await tx.maturityRequest.create({
        data: {
          investmentId,
          investorId: investor.id,
          requestedPackageId: input.reinvest?.packageId ?? null,
          requestedReinvestAmount: input.reinvest?.amount ?? null,
          requestedTenureYears: input.reinvest?.chosenTenureYears ?? null,
          requestedPayoutFrequency: input.reinvest?.payoutFrequency ?? null,
          investorNote: input.note ?? null,
          createdAt: now,
          updatedAt: now,
        },
        include: REQUEST_INCLUDE,
      });
      await auditLog(tx, { actor: userId, action: "maturity_request_created", entity: "maturity_request", entityId: created.id, details: { investmentId, option: input.option }, ip: meta.ip ?? undefined });
      const admins = await getUserIdsWithRoles(MATURITY_ADMIN_ROLES, tx);
      const { notificationIds } = await notifyMany(tx, { type: "maturity.request_received", userIds: admins, payload: { investmentId } });
      return { created, notificationIds };
    });
    await enqueueDispatch(outcome.notificationIds);
    return { request: requestView(outcome.created), alreadyOpen: false, created: true };
  } catch (err) {
    // Two requests at the same moment: the partial unique index lets one in, and the other gets that one back.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await prisma.maturityRequest.findFirst({ where: { investmentId, status: { in: [...OPEN_STATUSES] } }, include: REQUEST_INCLUDE });
      if (winner) return { request: requestView(winner), alreadyOpen: true, created: false };
    }
    throw err;
  }
}

/** The investor withdraws a request that has not been taken up yet. Once an administrator has confirmed the terms it is theirs to cancel. */
export async function cancelMaturityRequest(userId: string, investmentId: string, meta: { ip?: string | null } = {}) {
  await ownInvestment(userId, investmentId);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;
    const waiting = await tx.maturityRequest.findFirst({ where: { investmentId, status: "requested" }, select: { id: true } });
    if (!waiting) throw new ConflictError("There is no request of yours waiting to be taken up, so there is nothing to cancel. If we have already been in touch, tell us and we will change it.");
    // Once a withdrawal has been raised from it - in progress or paid - the request has been acted on.
    if (await hasRaisedWithdrawal(tx, investmentId)) throw new ConflictError("We have already started paying this out, so the request can no longer be cancelled. If something is not right, contact us and we will help.");
    await tx.maturityRequest.update({ where: { id: waiting.id }, data: { status: "cancelled", updatedAt: new Date() } });
    const request = await tx.maturityRequest.findUniqueOrThrow({ where: { id: waiting.id }, include: REQUEST_INCLUDE });
    await auditLog(tx, { actor: userId, action: "maturity_request_cancelled", entity: "maturity_request", entityId: request.id, details: { investmentId }, ip: meta.ip ?? undefined });
    return { request: requestView(request) };
  });
}
