import { Prisma } from "../generated/prisma/client";
import type { MaturityRequest } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../errors/AppError";
import { postTransaction, type PostingInput } from "../ledger/service";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { splitAmountByWeight } from "../ledger/rounding";
import { registerApprovalAction, type ApprovalExecutionContext } from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { completeActivation, resolveActivationSubjects } from "../investments/activation";
import { approvalDeciderActor, investorEventActor, recordInvestmentCreated } from "../investments/events";
import { newestInvestingAccountId } from "../investments/investingAccountLink";
import { findOwnInvestmentOrThrow, generateInvestmentReference, shapeInvestment } from "../investments/service";
import { resolveOwnInvestorProfile } from "../investors/service";
import { enqueueDispatch, notify } from "../notifications/service";
import { MATURITY_APPROVER_ROLES, PAYMENTS_ADMIN_ROLES, PLATFORM_CURRENCY } from "../config/constants";
import { settlementBalance } from "../withdrawals/availability";
import { closeOutIfResolved } from "./closeOut";
import { hasRaisedWithdrawal } from "./requestOutcome";
import { enqueueInvestmentCertificate, enqueueMaturityStatement } from "../jobs/statements";
import { checkReinvestTerms } from "./reinvestTerms";
import { poolShares } from "./settlement";
import { optionOf } from "./service";
import type { CommitReinvestmentInput } from "./schema";
import type { ConfirmPlanInput, ListRequestsQuery } from "./adminSchema";
import { BRAND } from "../config/brand";

/**
 * Reinvesting a matured investment's principal (Slice 5). Nothing here is automatic and no cash leaves the company:
 *
 *   1. the investor asks (maturity/service.ts), or an admin starts it after speaking with them;
 *   2. an admin CONFIRMS THE TERMS (package, amount, tenure for the Multi-Asset Fund, payout schedule). That sets the amount aside:
 *      it can no longer be withdrawn (withdrawals/availability.ts). Needs the investment to be settled, since the amount that can be
 *      reinvested is only known then;
 *   3. the investor starts the new investment from those terms (a draft with the amount, package and schedule fixed) and signs a
 *      NEW agreement through the normal e-sign flow. They accept the disclaimer and the professional declaration as for any investment;
 *   4. an admin raises the activation; a second admin (or the super admin directly) approves it. On approval, in one transaction:
 *        DR investor withdrawable / CR investor locked_principal           the principal is locked into the new investment
 *        DR category_allocation (new mix) / CR category_allocation (old mix)   the pool moves between verticals; no cash moves
 *      and the new investment is activated exactly as a funded one is (completeActivation). The matured investment is closed out if
 *      that was the last of its amount due.
 * Profits are never reinvested here: they are paid out on the investor's schedule. A reinvestment earns no agent commission until
 * Slice 6 decides whether it should: the new investment carries no agent.
 */

type Tx = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);
const usd = (d: Prisma.Decimal) => `${PLATFORM_CURRENCY} ${d.toFixed(2)}`;
const OPEN = ["requested", "plan_confirmed", "reinvestment_committed"] as const;

export interface MaturityActor {
  adminId: string;
  roles: string[];
  ip?: string | null;
}

// ---------- the admin confirms the terms ----------

export async function confirmReinvestmentPlan(actor: MaturityActor, investmentId: string, input: ConfirmPlanInput) {
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;
    const inv = await tx.investment.findUnique({ where: { id: investmentId }, include: { investor: { select: { userId: true, kycStatus: true } } } });
    if (!inv) throw new NotFoundError("Investment");
    const settlement = await tx.maturitySettlement.findFirst({ where: { investmentId, status: "settled" } });
    if (!settlement || inv.status !== "matured") throw new ConflictError("This investment has to be settled first: the amount that can be reinvested is only known once it is.");
    if (inv.investor.kycStatus !== "approved") throw new ConflictError("The investor's identity checks are not approved, so they cannot invest.");

    const open = await tx.maturityRequest.findFirst({ where: { investmentId, status: { in: [...OPEN] } } });
    if (open?.status === "reinvestment_committed") {
      throw new ConflictError("The investor has already started signing the new agreement, so the terms can no longer be changed here.");
    }

    // What can be reinvested: what is left of the amount due, counting back the part this request itself had set aside.
    const balance = await settlementBalance(tx, settlement);
    const available = balance.remaining.plus(open?.planAmount ?? ZERO);
    const partial = input.amount !== undefined;
    const terms = { packageId: input.packageId, amount: partial ? new Prisma.Decimal(input.amount!) : null, chosenTenureYears: input.chosenTenureYears ?? null, payoutFrequency: input.payoutFrequency };
    await checkReinvestTerms(tx, terms, { available, partial });
    const amount = terms.amount ?? available;

    const now = new Date();
    const plan = {
      planPackageId: input.packageId,
      planAmount: amount,
      planTenureYears: terms.chosenTenureYears,
      planPayoutFrequency: input.payoutFrequency,
      planConfirmedBy: actor.adminId,
      planConfirmedAt: now,
      adminNote: input.note ?? open?.adminNote ?? null,
      status: "plan_confirmed" as const,
      updatedAt: now,
    };
    const request = open
      ? await tx.maturityRequest.update({ where: { id: open.id }, data: plan })
      : await tx.maturityRequest.create({
          // Started by an admin after speaking with the investor: what was asked for is what was agreed.
          data: {
            investmentId,
            investorId: inv.investorId,
            requestedPackageId: input.packageId,
            requestedReinvestAmount: partial ? amount : null,
            requestedTenureYears: terms.chosenTenureYears,
            requestedPayoutFrequency: input.payoutFrequency,
            createdAt: now,
            ...plan,
          },
        });
    await auditLog(tx, {
      actor: actor.adminId,
      action: "reinvestment_plan_confirmed",
      entity: "maturity_request",
      entityId: request.id,
      details: { investmentId, packageId: input.packageId, amount: amount.toFixed(2), startedByAdmin: !open },
      ip: actor.ip ?? undefined,
    });
    const { notificationIds } = await notify(tx, { type: "investor.reinvestment_ready", userId: inv.investor.userId, payload: { investmentId } });
    return { requestId: request.id, notificationIds };
  });
  await enqueueDispatch(outcome.notificationIds);
  return getAdminRequest(outcome.requestId);
}

export async function declineRequest(actor: MaturityActor, requestId: string, note: string) {
  const notificationIds = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM maturity_requests WHERE id = ${requestId}::uuid FOR UPDATE`;
    const request = await tx.maturityRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundError("Request");
    if (request.status === "reinvestment_committed") throw new ConflictError("The investor has already started signing the new agreement, so this request can no longer be declined here.");
    if (request.status !== "requested" && request.status !== "plan_confirmed") throw new ConflictError("Only a request that is still open can be declined.");
    if (await hasRaisedWithdrawal(tx, request.investmentId)) throw new ConflictError("A withdrawal has already been raised for this investment, so the request can no longer be declined.");
    await tx.maturityRequest.update({ where: { id: requestId }, data: { status: "declined", adminNote: [request.adminNote, note].filter(Boolean).join("\n\n"), updatedAt: new Date() } });
    await auditLog(tx, { actor: actor.adminId, action: "maturity_request_declined", entity: "maturity_request", entityId: requestId, details: { investmentId: request.investmentId, wasStatus: request.status }, ip: actor.ip ?? undefined });
    // The investor is told there is an answer (never the note): they open the investment to read it.
    const investor = await tx.investorProfile.findUniqueOrThrow({ where: { id: request.investorId }, select: { userId: true } });
    return (await notify(tx, { type: "investor.maturity_request_declined", userId: investor.userId, payload: { investmentId: request.investmentId } })).notificationIds;
  });
  await enqueueDispatch(notificationIds);
  return getAdminRequest(requestId);
}

// ---------- the investor starts the new investment ----------

export async function commitReinvestment(userId: string, requestId: string, input: CommitReinvestmentInput, meta: { ip?: string | null } = {}) {
  const investor = await resolveOwnInvestorProfile(userId);
  const request = await prisma.maturityRequest.findFirst({ where: { id: requestId, investorId: investor.id } });
  if (!request) throw new NotFoundError("Request");
  if (request.status === "reinvestment_committed" && request.reinvestmentInvestmentId) {
    return { investment: shapeInvestment(await findOwnInvestmentOrThrow(investor.id, request.reinvestmentInvestmentId)), resumed: true };
  }
  if (request.status !== "plan_confirmed" || !request.planPackageId || !request.planAmount || !request.planPayoutFrequency) {
    throw new ConflictError("Your reinvestment has not been agreed with us yet. We will tell you when it is ready.");
  }
  if (investor.kycStatus !== "approved") throw new ForbiddenError(`Your KYC must be approved before you can invest (current status: ${investor.kycStatus ?? "not started"})`);
  if (!input.disclaimerAccepted) throw new BadRequestError("Package disclaimer must be accepted");
  if (!input.professionalDeclarationAccepted) throw new BadRequestError("Professional investor declaration must be accepted");

  // The terms agreed must still be investable (package still published, with terms and a disclaimer), as at any commit.
  const { pkg } = await checkReinvestTerms(
    prisma,
    { packageId: request.planPackageId, amount: request.planAmount, chosenTenureYears: request.planTenureYears, payoutFrequency: request.planPayoutFrequency },
    { available: request.planAmount.plus(1), partial: true },
  );

  try {
    const createdId = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM investments WHERE id = ${request.investmentId}::uuid FOR UPDATE`;
      const fresh = await tx.maturityRequest.findUniqueOrThrow({ where: { id: requestId } });
      if (fresh.status !== "plan_confirmed") throw new ConflictError("Your reinvestment has changed since you opened it. Please check it again.");
      const source = await tx.investment.findUniqueOrThrow({ where: { id: request.investmentId } });
      if (source.status !== "matured") throw new ConflictError("The investment this reinvestment comes from is no longer waiting to be paid out.");

      const now = new Date();
      const created = await tx.investment.create({
        data: {
          investorId: investor.id,
          packageId: pkg.id,
          investingAccountId: await newestInvestingAccountId(tx, investor.id),
          // No agent: whether a reinvestment earns commission is for Slice 6 to decide, and it must not be paid twice on the same capital.
          agentId: null,
          principal: request.planAmount!,
          payoutFrequency: request.planPayoutFrequency,
          chosenTenureYears: request.planTenureYears,
          status: "draft",
          internalRef: await generateInvestmentReference(),
          reinvestedFromInvestmentId: request.investmentId,
          professionalDeclarationAccepted: true,
          professionalDeclarationAcceptedAt: now,
          disclaimerAcceptedText: pkg.disclaimerText,
          disclaimerAcceptedAt: now,
          createdAt: now,
        },
      });
      await recordInvestmentCreated(tx, created, investorEventActor(userId), { principal: request.planAmount!.toFixed(2), payoutFrequency: request.planPayoutFrequency!, reinvestedFrom: request.investmentId });
      await tx.maturityRequest.update({ where: { id: requestId }, data: { status: "reinvestment_committed", reinvestmentInvestmentId: created.id, updatedAt: now } });
      await auditLog(tx, { actor: userId, action: "reinvestment_started", entity: "investment", entityId: created.id, details: { requestId, reinvestedFrom: request.investmentId }, ip: meta.ip ?? undefined });
      return created.id;
    });
    return { investment: shapeInvestment(await findOwnInvestmentOrThrow(investor.id, createdId)), resumed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new ConflictError("You already have an unfinished investment in this package. Finish or remove it first, then start this reinvestment again.");
    }
    throw err;
  }
}

// ---------- the admin funds and activates it ----------

async function activationChecks(tx: Tx, newInvestmentId: string) {
  const inv = await tx.investment.findUnique({ where: { id: newInvestmentId } });
  if (!inv || !inv.reinvestedFromInvestmentId) throw new NotFoundError("Reinvestment");
  if (inv.status !== "docs_signed") throw new ConflictError("The investor has not signed the new agreement yet, or it has already been activated.");
  const request = await tx.maturityRequest.findFirst({ where: { reinvestmentInvestmentId: inv.id, status: "reinvestment_committed" } });
  if (!request || !request.planAmount || !request.planPackageId) throw new ConflictError("There is no agreed reinvestment behind this investment.");
  if (!inv.principal.equals(request.planAmount) || inv.packageId !== request.planPackageId || inv.payoutFrequency !== request.planPayoutFrequency || inv.chosenTenureYears !== request.planTenureYears) {
    throw new ConflictError("The new investment no longer matches the terms that were agreed.");
  }
  const source = await tx.investment.findUniqueOrThrow({ where: { id: inv.reinvestedFromInvestmentId } });
  const settlement = await tx.maturitySettlement.findFirst({ where: { investmentId: source.id, status: "settled" } });
  if (source.status !== "matured" || !settlement) throw new ConflictError("The investment this comes from is not waiting to be paid out any more.");
  const balance = await settlementBalance(tx, settlement);
  if (balance.remaining.lt(0)) throw new ConflictError("More has been set aside from the matured investment than its amount due. Ask the finance team to check.");
  const withdrawable = await tx.ledgerAccount.findUnique({
    where: { ownerType_ownerId_accountType_currency: { ownerType: "investor", ownerId: inv.investorId, accountType: "withdrawable", currency: PLATFORM_CURRENCY } },
    select: { balance: true },
  });
  if (!withdrawable || withdrawable.balance.lt(request.planAmount)) throw new ConflictError("The investor's withdrawable balance in the ledger is lower than the amount to reinvest. Ask the finance team to check the ledger.");
  return { inv, request, source, settlement };
}

export async function raiseReinvestmentActivation(actor: MaturityActor, newInvestmentId: string) {
  const outcome = await prisma.$transaction(async (tx) => {
    const first = await tx.investment.findUnique({ where: { id: newInvestmentId }, select: { reinvestedFromInvestmentId: true } });
    if (!first || !first.reinvestedFromInvestmentId) throw new NotFoundError("Reinvestment");
    // The matured investment first, then the new one: the order a settlement and a withdrawal take their locks in.
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${first.reinvestedFromInvestmentId}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${newInvestmentId}::uuid FOR UPDATE`;
    const { inv, request, source } = await activationChecks(tx, newInvestmentId);
    if (await tx.approvalRequest.findFirst({ where: { entityType: "investment", action: "activate_reinvestment", entityId: newInvestmentId, status: "pending" }, select: { id: true } })) {
      throw new ConflictError("This reinvestment is already waiting for approval.");
    }
    await auditLog(tx, { actor: actor.adminId, action: "reinvestment_activation_raised", entity: "investment", entityId: newInvestmentId, details: { reinvestedFrom: source.id, amount: request.planAmount!.toFixed(2) }, ip: actor.ip ?? undefined });
    const approval = await raiseApprovalRequestInTx(
      tx,
      actor.adminId,
      actor.roles,
      {
        entityType: "investment",
        action: "activate_reinvestment",
        entityId: newInvestmentId,
        requestedAmount: request.planAmount!.toString(),
        remarks: `Fund and activate the reinvestment ${inv.internalRef}: ${usd(request.planAmount!)} of principal from the matured investment ${source.internalRef}, moved inside ${BRAND.company} with no cash leaving.`,
        payload: { investmentId: newInvestmentId, reinvestedFrom: source.id, amount: request.planAmount!.toFixed(2) },
      },
      { ip: actor.ip },
    );
    return { approvalRequestId: approval.dto.id, notificationIds: approval.notificationIds, afterCommit: approval.afterCommit };
  });
  await enqueueDispatch(outcome.notificationIds);
  await runAfterCommit(outcome.afterCommit);
  const row = await prisma.investment.findUniqueOrThrow({ where: { id: newInvestmentId }, select: { status: true } });
  return { investmentId: newInvestmentId, status: row.status, approvalRequestId: outcome.approvalRequestId };
}

async function executeReinvestmentActivation(tx: Tx, ctx: ApprovalExecutionContext): Promise<{ notificationIds: string[]; afterCommit?: () => Promise<void> }> {
  const notificationIds: string[] = [];
  const first = await tx.investment.findUnique({ where: { id: ctx.entityId }, select: { reinvestedFromInvestmentId: true } });
  if (!first?.reinvestedFromInvestmentId) throw new NotFoundError("Reinvestment");
  await tx.$queryRaw`SELECT id FROM investments WHERE id = ${first.reinvestedFromInvestmentId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM investments WHERE id = ${ctx.entityId}::uuid FOR UPDATE`;
  const { inv, request, source } = await activationChecks(tx, ctx.entityId);
  const R = request.planAmount!;

  const newMix = await tx.packageAllocation.findMany({ where: { packageId: inv.packageId }, orderBy: { categoryId: "asc" } });
  if (newMix.length === 0) throw new ConflictError("This package has no category allocations configured — cannot activate");
  const postings: PostingInput[] = [
    { ownerType: "investor", ownerId: inv.investorId, accountType: "withdrawable", direction: "debit", amount: R },
    { ownerType: "investor", ownerId: inv.investorId, accountType: "locked_principal", direction: "credit", amount: R },
  ];
  for (const share of splitAmountByWeight(R, newMix.map((a) => ({ key: a.categoryId, weight: a.weight })))) {
    if (!share.amount.isZero()) postings.push({ ownerType: "category", ownerId: share.key, accountType: "category_allocation", direction: "debit", amount: share.amount });
  }
  for (const share of await poolShares(tx, source.id, R)) {
    if (!share.amount.isZero()) postings.push({ ownerType: "category", ownerId: share.key, accountType: "category_allocation", direction: "credit", amount: share.amount });
  }
  await postTransaction(tx, {
    idempotencyKey: `reinvestment:${inv.id}`,
    type: "reinvestment",
    ...(await approvalLedgerActors(tx, ctx.requestId)),
    sourceType: "investment",
    sourceId: inv.id,
    reference: inv.internalRef,
    remarks: `${usd(R)} of the principal of the matured investment ${source.internalRef} was reinvested as ${inv.internalRef}: it is locked in again and the pool moved between verticals to match the new investment. No cash moved.`,
    postings,
  });

  await completeActivation(tx, {
    investment: inv,
    allocations: newMix,
    deployedPrincipal: R,
    from: ["docs_signed"],
    requestId: ctx.requestId,
    extraData: { amountReceived: R },
    extraMetadata: { reinvestedFrom: source.id },
    notificationIds,
  });

  await tx.maturityRequest.update({ where: { id: request.id }, data: { status: "completed", updatedAt: new Date() } });
  const decider = await approvalDeciderActor(tx, ctx.requestId);
  const closed = await closeOutIfResolved(tx, source.id, decider);
  await auditLog(tx, { actor: decider.id ?? inv.investorId, action: "reinvestment_activated", entity: "investment", entityId: inv.id, details: { reinvestedFrom: source.id, amount: R.toFixed(2), approvalRequestId: ctx.requestId } });
  // Once this has committed: the new investment's confirmation, and if that was the last of the matured investment, its maturity statement.
  return {
    notificationIds,
    afterCommit: async () => {
      await enqueueInvestmentCertificate(inv.id);
      if (closed) await enqueueMaturityStatement(source.id);
    },
  };
}

registerApprovalAction({
  entityType: "investment",
  action: "activate_reinvestment",
  movesMoney: true,
  summary: `Activates a reinvestment: locks the investor's matured principal into the new investment they have signed for and moves the pool to the new package's mix. The money stays inside ${BRAND.company}; nothing is paid out.`,
  raiserRoles: PAYMENTS_ADMIN_ROLES,
  approverRoles: MATURITY_APPROVER_ROLES,
  computeFingerprint: async (tx, entityId) => {
    const inv = await tx.investment.findUnique({ where: { id: entityId }, include: { reinvestedFrom: { select: { status: true } } } });
    if (!inv) return "missing";
    const request = await tx.maturityRequest.findFirst({ where: { reinvestmentInvestmentId: inv.id }, select: { status: true, planAmount: true } });
    return [inv.status, inv.principal.toFixed(2), inv.reinvestedFrom?.status ?? "none", request?.status ?? "none", request?.planAmount?.toFixed(2) ?? "none"].join(":");
  },
  describe: async (entityId) => {
    const inv = await prisma.investment.findUnique({ where: { id: entityId }, include: { investor: { select: { fullName: true } }, package: { select: { name: true } }, reinvestedFrom: { select: { internalRef: true } } } });
    if (!inv) return null;
    return { internalRef: inv.internalRef, reinvestedFrom: inv.reinvestedFrom?.internalRef ?? null, investorName: inv.investor.fullName, packageName: inv.package.name, amount: inv.principal.toFixed(2), investmentStatus: inv.status };
  },
  resolveSubjects: resolveActivationSubjects,
  execute: async (tx, ctx) => executeReinvestmentActivation(tx, ctx),
  // Raising it changed nothing, so withdrawing the request leaves the investment signed and waiting, to be raised again.
  onWithdrawn: async () => undefined,
});

// ---------- reading, for admins ----------

const ADMIN_INCLUDE = {
  investor: { select: { id: true, fullName: true, investorRfid: true } },
  investment: { select: { id: true, internalRef: true, status: true } },
  requestedPackage: { select: { id: true, name: true } },
  planPackage: { select: { id: true, name: true } },
  reinvestmentInvestment: { select: { id: true, status: true } },
} satisfies Prisma.MaturityRequestInclude;
type AdminRow = Prisma.MaturityRequestGetPayload<{ include: typeof ADMIN_INCLUDE }>;

export function buildRequestsWhere(query: Pick<ListRequestsQuery, "state">): Prisma.MaturityRequestWhereInput {
  switch (query.state) {
    case "awaiting_plan":
      return { status: "requested" };
    case "awaiting_signature":
      return { OR: [{ status: "plan_confirmed" }, { status: "reinvestment_committed", reinvestmentInvestment: { status: "draft" } }] };
    case "ready_to_fund":
      return { status: "reinvestment_committed", reinvestmentInvestment: { status: "docs_signed" } };
    case "open":
      return { status: { in: [...OPEN] } };
    default:
      return {};
  }
}

export function countRequests(state: ListRequestsQuery["state"]): Promise<number> {
  return prisma.maturityRequest.count({ where: buildRequestsWhere({ state }) });
}

async function adminView(rows: AdminRow[]) {
  const dues = await prisma.maturitySettlement.findMany({ where: { investmentId: { in: rows.map((r) => r.investmentId) }, status: "settled" }, select: { investmentId: true, amountDue: true } });
  const dueOf = new Map(dues.map((d) => [d.investmentId, d.amountDue]));
  const actors = await resolveActors(prisma, rows.map((r) => r.planConfirmedBy));
  return rows.map((r: AdminRow & MaturityRequest) => ({
    id: r.id,
    status: r.status,
    option: optionOf(r),
    investor: { id: r.investor.id, fullName: r.investor.fullName, rfid: r.investor.investorRfid },
    investment: { id: r.investment.id, internalRef: r.investment.internalRef, status: r.investment.status, amountDue: dueOf.get(r.investmentId)?.toFixed(2) ?? null },
    requested: { package: r.requestedPackage, amount: r.requestedReinvestAmount?.toFixed(2) ?? null, chosenTenureYears: r.requestedTenureYears, payoutFrequency: r.requestedPayoutFrequency, note: r.investorNote },
    plan:
      r.planPackage && r.planAmount && r.planPayoutFrequency && r.planConfirmedAt
        ? { package: r.planPackage, amount: r.planAmount.toFixed(2), chosenTenureYears: r.planTenureYears, payoutFrequency: r.planPayoutFrequency, confirmedBy: actorOf(r.planConfirmedBy, actors), confirmedAt: r.planConfirmedAt.toISOString() }
        : null,
    adminNote: r.adminNote,
    reinvestment: r.reinvestmentInvestment ? { investmentId: r.reinvestmentInvestment.id, status: r.reinvestmentInvestment.status, readyToFund: r.status === "reinvestment_committed" && r.reinvestmentInvestment.status === "docs_signed" } : null,
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function listRequests(query: ListRequestsQuery) {
  const where = buildRequestsWhere(query);
  const [total, rows] = await Promise.all([
    prisma.maturityRequest.count({ where }),
    prisma.maturityRequest.findMany({ where, include: ADMIN_INCLUDE, orderBy: [{ createdAt: "asc" }, { id: "asc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  return { requests: await adminView(rows), total, page: query.page, pageSize: query.pageSize };
}

/** The investment's most recent request (any state), in the admin's view; null when the investor never asked and no admin started one. */
export async function getLatestAdminRequestFor(investmentId: string) {
  const row = await prisma.maturityRequest.findFirst({ where: { investmentId }, include: ADMIN_INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  return row ? (await adminView([row]))[0] : null;
}

export async function getAdminRequest(id: string) {
  const row = await prisma.maturityRequest.findUnique({ where: { id }, include: ADMIN_INCLUDE });
  if (!row) throw new NotFoundError("Request");
  return { request: (await adminView([row]))[0] };
}
