import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { EarlyExitRequest, MaturitySettlement } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { ConflictError, NotFoundError, ValidationError } from "../errors/AppError";
import { registerApprovalAction, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry } from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { approvalDeciderActor, transitionInvestment } from "../investments/events";
import { resolveOwnInvestorProfile } from "../investors/service";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import { MATURITY_ADMIN_ROLES, MATURITY_APPROVER_ROLES, PAYMENTS_ADMIN_ROLES, PLATFORM_CURRENCY } from "../config/constants";
import { clawBackUnpaidCommission } from "./commissionHook";
import { containsPattern } from "../lib/likePattern";
import { utcDay } from "./dates";
import { currentReturnFigures, postSettlement, settleRejectedSettlements, settlementBlockers, settlementView } from "./settlement";
import type { DecideEarlyExitInput, ListEarlyExitsQuery, RaiseEarlyExitSettlementInput } from "./adminSchema";
import type { EarlyExitRequestInput } from "./schema";
import { BRAND } from "../config/brand";

/**
 * Early exit (Slice 5; Clause 12 of the agreement). The investor asks in writing; the company may approve, reject, defer or attach
 * conditions (a decision by an admin or the super admin, recorded and audited, with a note the investor can read). On approval an admin
 * enters the costs and deductions the clause allows, by category, each with a note, and a second admin (or the super admin directly, with
 * the step-up code) approves them. That approval is what makes the exit EFFECTIVE:
 *
 *   - the investment's maturity date becomes the effective date (the signed date is kept in `original_maturity_date`) and it becomes
 *     `matured`, so accrual stops: the last day it earns is the day before; any agent commission earned and unpaid is clawed back (Slice 6's hook);
 *   - its settlement is then COMPLETED as soon as every profit period covering its earning days is published and accrued (the same
 *     rule as a settlement at maturity, because the buffer and the advance are only final then): the principal is unlocked, the buffer goes to
 *     the company, the advance is recovered or written off, and the deductions are taken from what the investor is owed. For an exit in the
 *     middle of a quarter that is when the quarter's profit period closes. A person does nothing more: the approval already covers it, and
 *     the completion runs at the end of the approval if it can, after each profit period's accrual, and in the daily maturity pass.
 *   - the investor is then owed the principal less the deductions, withdrawn (or reinvested) exactly as at maturity.
 * Amounts the admin entered are provisional until then: the advance deduction is the lesser of what was approved and what is outstanding
 * when the settlement is completed.
 */

type Tx = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);
const usd = (d: Prisma.Decimal) => `${PLATFORM_CURRENCY} ${d.toFixed(2)}`;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const OPEN_STATUSES = ["requested", "under_review", "deferred", "conditions_attached", "approved"] as const;
const BEFORE_APPROVAL = ["requested", "under_review", "deferred", "conditions_attached"] as const;

export interface EarlyExitActor {
  adminId: string;
  roles: string[];
  ip?: string | null;
}

// ---------- the investor ----------

export function ownView(r: EarlyExitRequest) {
  return {
    id: r.id,
    status: r.status,
    message: r.investorMessage,
    decisionNote: r.decisionNote,
    conditions: r.conditions,
    deferredUntil: r.deferredUntil ? isoDay(r.deferredUntil) : null,
    decidedAt: r.decidedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  };
}

async function ownRunningInvestment(userId: string, investmentId: string) {
  const investor = await resolveOwnInvestorProfile(userId);
  const investment = await prisma.investment.findFirst({ where: { id: investmentId, investorId: investor.id } });
  if (!investment || !["active", "matured", "withdrawn"].includes(investment.status)) throw new NotFoundError("Investment");
  return { investor, investment };
}

export async function getOwnEarlyExit(userId: string, investmentId: string) {
  await ownRunningInvestment(userId, investmentId);
  const latest = await prisma.earlyExitRequest.findFirst({ where: { investmentId }, orderBy: { createdAt: "desc" } });
  return { request: latest ? ownView(latest) : null };
}

export async function requestEarlyExit(userId: string, investmentId: string, input: EarlyExitRequestInput, meta: { ip?: string | null } = {}) {
  const { investor, investment } = await ownRunningInvestment(userId, investmentId);
  const open = await prisma.earlyExitRequest.findFirst({ where: { investmentId, status: { in: [...OPEN_STATUSES] } } });
  if (open) return { request: ownView(open), alreadyOpen: true, created: false };
  if (investment.status !== "active" || !investment.maturityDate || investment.maturityDate.getTime() <= utcDay(new Date()).getTime()) {
    throw new ConflictError("An early exit can only be asked for while the investment is still running, before its maturity date.");
  }
  try {
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;
      const now = new Date();
      const created = await tx.earlyExitRequest.create({ data: { investmentId, investorId: investor.id, investorMessage: input.message, createdAt: now, updatedAt: now } });
      // The message is the investor's own words: it is on the request and nowhere else (no audit entry, notice or log carries it).
      await auditLog(tx, { actor: userId, action: "early_exit_requested", entity: "early_exit_request", entityId: created.id, details: { investmentId }, ip: meta.ip ?? undefined });
      const admins = await getUserIdsWithRoles(MATURITY_ADMIN_ROLES, tx);
      const { notificationIds } = await notifyMany(tx, { type: "early_exit.requested", userIds: admins, payload: { investmentId } });
      return { created, notificationIds };
    });
    await enqueueDispatch(outcome.notificationIds);
    return { request: ownView(outcome.created), alreadyOpen: false, created: true };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await prisma.earlyExitRequest.findFirst({ where: { investmentId, status: { in: [...OPEN_STATUSES] } } });
      if (winner) return { request: ownView(winner), alreadyOpen: true, created: false };
    }
    throw err;
  }
}

/** The investor withdraws a request before the company has approved it. Once approved, it is the company's to change. */
export async function cancelEarlyExit(userId: string, investmentId: string, meta: { ip?: string | null } = {}) {
  await ownRunningInvestment(userId, investmentId);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;
    const open = await tx.earlyExitRequest.findFirst({ where: { investmentId, status: { in: [...BEFORE_APPROVAL] } } });
    if (!open) throw new ConflictError("There is no early exit request of yours that can still be withdrawn. If it has been approved, tell us and we will change it.");
    const updated = await tx.earlyExitRequest.update({ where: { id: open.id }, data: { status: "cancelled", updatedAt: new Date() } });
    await auditLog(tx, { actor: userId, action: "early_exit_cancelled", entity: "early_exit_request", entityId: open.id, details: { investmentId }, ip: meta.ip ?? undefined });
    return { request: ownView(updated) };
  });
}

// ---------- the company decides ----------

export async function decideEarlyExit(actor: EarlyExitActor, requestId: string, input: DecideEarlyExitInput) {
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM early_exit_requests WHERE id = ${requestId}::uuid FOR UPDATE`;
    const request = await tx.earlyExitRequest.findUnique({ where: { id: requestId }, include: { investor: { select: { userId: true } } } });
    if (!request) throw new NotFoundError("Request");
    if (!(OPEN_STATUSES as readonly string[]).includes(request.status)) throw new ConflictError("This request has already been settled, rejected or withdrawn.");
    if (request.status === "approved" && (await tx.maturitySettlement.findFirst({ where: { earlyExitRequestId: requestId, status: { in: ["pending_approval", "settled"] } }, select: { id: true } }))) {
      throw new ConflictError("The deductions for this exit have already been raised, so the decision can no longer be changed here.");
    }
    const status = ({ approve: "approved", reject: "rejected", defer: "deferred", condition: "conditions_attached" } as const)[input.decision];
    const inv = await tx.investment.findUniqueOrThrow({ where: { id: request.investmentId } });
    if (input.decision === "approve" && (inv.status !== "active" || !inv.maturityDate || inv.maturityDate.getTime() <= utcDay(new Date()).getTime())) {
      throw new ConflictError("This investment is no longer running, so an early exit cannot be approved. It is settled at maturity.");
    }
    const now = new Date();
    const updated = await tx.earlyExitRequest.update({
      where: { id: requestId },
      data: {
        status,
        decisionNote: input.noteToInvestor ?? null,
        conditions: input.decision === "condition" ? input.conditions! : null,
        deferredUntil: input.decision === "defer" && input.deferredUntil ? new Date(`${input.deferredUntil}T00:00:00Z`) : null,
        decidedBy: actor.adminId,
        decidedAt: now,
        updatedAt: now,
      },
    });
    // Ids and the outcome only: the notes are for the investor, not for an audit entry.
    await auditLog(tx, { actor: actor.adminId, action: "early_exit_decided", entity: "early_exit_request", entityId: requestId, details: { investmentId: request.investmentId, from: request.status, decision: input.decision }, ip: actor.ip ?? undefined });
    const { notificationIds } = await notify(tx, { type: "investor.early_exit_decided", userId: request.investor.userId, payload: { investmentId: request.investmentId } });
    return { updated, notificationIds };
  });
  await enqueueDispatch(outcome.notificationIds);
  return getEarlyExit(requestId);
}

// ---------- the deductions, and the second admin ----------

export async function raiseEarlyExitSettlement(actor: EarlyExitActor, requestId: string, input: RaiseEarlyExitSettlementInput) {
  await settleRejectedSettlements();
  const deduction = new Prisma.Decimal(input.advanceDeduction ?? "0");
  const reason = input.reason?.trim() || null;
  if (deduction.gt(0) && !reason) throw new ValidationError({ field: "reason", message: "Say why part of the advance is being taken from the principal." });
  const lines = input.deductions.map((d) => ({ ...d, amount: new Prisma.Decimal(d.amount) }));
  const total = lines.reduce((t, d) => t.plus(d.amount), ZERO);

  let outcome: { approvalRequestId: string; notificationIds: string[]; afterCommit?: () => Promise<void> };
  try {
    outcome = await prisma.$transaction(async (tx) => {
      const request = await tx.earlyExitRequest.findUnique({ where: { id: requestId } });
      if (!request) throw new NotFoundError("Request");
      await tx.$queryRaw`SELECT id FROM investments WHERE id = ${request.investmentId}::uuid FOR UPDATE`;
      const inv = await tx.investment.findUniqueOrThrow({ where: { id: request.investmentId } });
      if (request.status !== "approved") throw new ConflictError("The company has not approved this early exit yet, so its deductions cannot be raised.");
      if (inv.status !== "active" || !inv.maturityDate || inv.maturityDate.getTime() <= utcDay(new Date()).getTime()) {
        throw new ConflictError("This investment is no longer running, so it is settled at maturity instead.");
      }
      if (await tx.maturitySettlement.findFirst({ where: { investmentId: inv.id, status: { in: ["pending_approval", "settled"] } }, select: { id: true } })) {
        throw new ConflictError("A settlement for this investment is already waiting for approval or has been made.");
      }
      const figures = await currentReturnFigures(tx, inv.id);
      if (deduction.gt(figures.advance)) {
        throw new ValidationError({ field: "advanceDeduction", message: `Only ${usd(figures.advance)} of ${BRAND.company}'s advance is still unrecovered, so no more than that can be taken from the principal.`, outstanding: figures.advance.toFixed(2) });
      }
      const amountDue = inv.principal.minus(deduction).minus(total);
      if (amountDue.lte(0)) throw new ValidationError({ field: "deductions", message: "The deductions cannot take the whole of the principal." });

      const now = new Date();
      const approvalRequestId = randomUUID();
      const settlement = await tx.maturitySettlement.create({
        data: {
          investmentId: inv.id,
          investorId: inv.investorId,
          kind: "early_exit",
          earlyExitRequestId: request.id,
          // Provisional: the buffer, the advance and the date are re-read when the settlement is completed.
          principalUnlocked: inv.principal,
          bufferReleased: figures.buffer,
          advanceOutstanding: figures.advance,
          advanceDeducted: deduction,
          advanceWrittenOff: figures.advance.minus(deduction),
          advanceReason: deduction.gt(0) ? reason : null,
          exitDeductionsTotal: total,
          amountDue,
          effectiveDate: utcDay(now),
          approvalRequestId,
          raisedBy: actor.adminId,
          createdAt: now,
          updatedAt: now,
        },
      });
      for (const line of lines) await tx.settlementDeduction.create({ data: { settlementId: settlement.id, category: line.category, amount: line.amount, note: line.note, createdAt: now } });
      await auditLog(tx, {
        actor: actor.adminId,
        action: "early_exit_settlement_raised",
        entity: "maturity_settlement",
        entityId: settlement.id,
        details: { investmentId: inv.id, requestId: request.id, approvalRequestId, deductionLines: lines.length, deducting: deduction.gt(0) },
        ip: actor.ip ?? undefined,
      });
      const approval = await raiseApprovalRequestInTx(
        tx,
        actor.adminId,
        actor.roles,
        {
          requestId: approvalRequestId,
          entityType: "early_exit",
          action: "settle",
          entityId: settlement.id,
          requestedAmount: inv.principal.toString(),
          remarks: `Exit investment ${inv.internalRef} early: it stops earning from the day this is approved and the investor is owed ${usd(inv.principal)} of principal less ${usd(total.plus(deduction))} of deductions.`,
          payload: { settlementId: settlement.id, investmentId: inv.id, kind: "early_exit", principal: inv.principal.toFixed(2), deductions: total.toFixed(2) },
        },
        { ip: actor.ip },
      );
      return { approvalRequestId, notificationIds: approval.notificationIds, afterCommit: approval.afterCommit };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError("A settlement for this investment is already waiting for approval or has been made.");
    throw err;
  }
  await enqueueDispatch(outcome.notificationIds);
  await runAfterCommit(outcome.afterCommit);
  return { ...(await getEarlyExit(requestId)), approvalRequestId: outcome.approvalRequestId };
}

/** The approval's execute(): the exit takes effect today. The unlock itself follows once the last profit period is in. */
async function executeEarlyExit(tx: Tx, ctx: ApprovalExecutionContext): Promise<{ notificationIds: string[]; afterCommit: () => Promise<void> }> {
  const settlement = await tx.maturitySettlement.findUnique({ where: { id: ctx.entityId } });
  if (!settlement) throw new NotFoundError("Settlement");
  if (settlement.approvalRequestId !== ctx.requestId) throw new ConflictError("This approval is not the one raised for this early exit.");
  if (settlement.status !== "pending_approval" || settlement.kind !== "early_exit" || !settlement.earlyExitRequestId) throw new ConflictError("This early exit is no longer waiting for approval.");

  await tx.$queryRaw`SELECT id FROM investments WHERE id = ${settlement.investmentId}::uuid FOR UPDATE`;
  const inv = await tx.investment.findUniqueOrThrow({ where: { id: settlement.investmentId } });
  const today = utcDay(new Date());
  if (inv.status !== "active" || !inv.maturityDate || inv.maturityDate.getTime() <= today.getTime()) throw new ConflictError("This investment is no longer running, so it is settled at maturity instead.");
  const request = await tx.earlyExitRequest.findUniqueOrThrow({ where: { id: settlement.earlyExitRequestId } });
  if (request.status !== "approved") throw new ConflictError("The company's approval of this early exit has changed. Cancel this and raise it again.");

  const decider = await approvalDeciderActor(tx, ctx.requestId);
  const moved = await transitionInvestment(tx, {
    investmentId: inv.id,
    from: ["active"],
    to: "matured",
    type: "early_exit_effective",
    actor: decider,
    // The signed maturity date is kept; from now the date that counts is this one, so the last earning day is yesterday.
    data: { maturityDate: today, originalMaturityDate: inv.maturityDate },
    metadata: { settlementId: settlement.id, originalMaturityDate: isoDay(inv.maturityDate) },
  });
  if (!moved.changed) throw new ConflictError("This investment is no longer running.");
  await tx.maturitySettlement.update({ where: { id: settlement.id }, data: { effectiveDate: today, updatedAt: new Date() } });
  const commissionNotices = await clawBackUnpaidCommission(tx, inv.id, ctx.requestId);
  await auditLog(tx, { actor: decider.id ?? settlement.raisedBy, action: "early_exit_effective", entity: "investment", entityId: inv.id, details: { settlementId: settlement.id, originalMaturityDate: isoDay(inv.maturityDate), effectiveDate: isoDay(today), approvalRequestId: ctx.requestId } });
  return { notificationIds: commissionNotices, afterCommit: async () => void (await finishEarlyExitSettlements()) };
}

/**
 * Completes every approved early exit whose profit periods are all in: re-reads the buffer and the advance (final now), takes the advance
 * deduction as the lesser of what was approved and what is outstanding, and posts the settlement exactly as at maturity, plus the deductions.
 * Safe to call at any time and from anywhere: each settlement is done in its own transaction under its row lock, and one already done
 * is skipped. Returns how many it completed.
 */
export async function finishEarlyExitSettlements(): Promise<number> {
  const waiting = await prisma.maturitySettlement.findMany({
    where: { kind: "early_exit", status: "pending_approval", investment: { status: "matured" } },
    select: { id: true, approvalRequestId: true },
  });
  let done = 0;
  for (const { id, approvalRequestId } of waiting) {
    if (!approvalRequestId) continue;
    const approved = await prisma.approvalRequest.findFirst({ where: { id: approvalRequestId, status: "approved" }, select: { id: true } });
    if (!approved) continue; // still waiting for its second admin
    const finished = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM maturity_settlements WHERE id = ${id}::uuid FOR UPDATE`;
      const settlement = await tx.maturitySettlement.findUniqueOrThrow({ where: { id } });
      if (settlement.status !== "pending_approval") return false;
      await tx.$queryRaw`SELECT id FROM investments WHERE id = ${settlement.investmentId}::uuid FOR UPDATE`;
      const inv = await tx.investment.findUniqueOrThrow({ where: { id: settlement.investmentId } });
      if (inv.status !== "matured") return false;
      const blockers = (await settlementBlockers(tx, inv)).filter((b) => b.code !== "settlement_exists");
      if (blockers.length > 0) return false;

      const figures = await currentReturnFigures(tx, inv.id);
      const deducted = settlement.advanceDeducted.gt(figures.advance) ? figures.advance : settlement.advanceDeducted;
      const updated = await tx.maturitySettlement.update({
        where: { id },
        data: {
          principalUnlocked: inv.principal,
          bufferReleased: figures.buffer,
          advanceOutstanding: figures.advance,
          advanceDeducted: deducted,
          advanceWrittenOff: figures.advance.minus(deducted),
          advanceReason: deducted.gt(0) ? settlement.advanceReason : null,
          amountDue: inv.principal.minus(deducted).minus(settlement.exitDeductionsTotal),
          updatedAt: new Date(),
        },
      });
      if (updated.amountDue.lte(0)) throw new Error(`Early exit settlement ${id} would leave nothing for the investor once its figures are final.`);
      const decider = await approvalDeciderActor(tx, approvalRequestId);
      await postSettlement(tx, updated, inv, decider.id ?? settlement.raisedBy, approvalRequestId);
      await tx.earlyExitRequest.updateMany({ where: { id: settlement.earlyExitRequestId!, status: "approved" }, data: { status: "settled", updatedAt: new Date() } });
      return true;
    });
    if (finished) done += 1;
  }
  return done;
}

registerApprovalAction({
  entityType: "early_exit",
  action: "settle",
  movesMoney: true,
  summary:
    "Ends an investment early, as the agreement allows and the company has agreed: it stops earning from today, and its principal less the costs and deductions entered becomes the investor's to withdraw once its last profit period is in. Nothing is paid out by this step.",
  raiserRoles: PAYMENTS_ADMIN_ROLES,
  approverRoles: MATURITY_APPROVER_ROLES,
  computeFingerprint: async (tx, settlementId) => {
    const s = await tx.maturitySettlement.findUnique({ where: { id: settlementId }, include: { investment: { select: { status: true, principal: true, maturityDate: true } }, earlyExitRequest: { select: { status: true } } } });
    if (!s) return "missing";
    return [s.status, s.investment.status, s.investment.principal.toFixed(2), s.investment.maturityDate ? isoDay(s.investment.maturityDate) : "none", s.earlyExitRequest?.status ?? "none", s.exitDeductionsTotal.toFixed(2), s.advanceDeducted.toFixed(2)].join(":");
  },
  describe: async (settlementId) => {
    const s = await prisma.maturitySettlement.findUnique({ where: { id: settlementId }, include: { investment: { select: { internalRef: true, maturityDate: true } }, investor: { select: { fullName: true } }, deductions: { orderBy: { createdAt: "asc" } } } });
    if (!s) return null;
    return {
      kind: s.kind,
      internalRef: s.investment.internalRef,
      investorName: s.investor.fullName,
      principal: s.principalUnlocked.toFixed(2),
      signedMaturityDate: s.investment.maturityDate ? isoDay(s.investment.maturityDate) : null,
      deductions: s.deductions.map((d) => ({ category: d.category, amount: d.amount.toFixed(2), note: d.note })),
      deductionsTotal: s.exitDeductionsTotal.toFixed(2),
      bufferToBricketX: s.bufferReleased.toFixed(2),
      advanceOutstanding: s.advanceOutstanding.toFixed(2),
      advanceDeductedFromPrincipal: s.advanceDeducted.toFixed(2),
      reasonForAdvanceDeduction: s.advanceReason,
      amountDueToInvestor: s.amountDue.toFixed(2),
      note: "The buffer, the advance and the date are provisional: they are read again when the last profit period is in, and the advance deduction is then the lesser of this and what is outstanding.",
    };
  },
  resolveSubjects: async (db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> => {
    const rows = await db.maturitySettlement.findMany({
      where: { id: { in: entries.map((e) => e.entityId) } },
      include: { investment: { select: { id: true, internalRef: true, package: { select: { name: true } } } }, investor: { select: { id: true, fullName: true, investorRfid: true, user: { select: { email: true } } } } },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out = new Map<string, ApprovalSubject>();
    for (const entry of entries) {
      const r = byId.get(entry.entityId);
      if (!r) continue;
      out.set(entry.key, {
        investorId: r.investor.id,
        investorName: r.investor.fullName,
        investorEmail: r.investor.user.email,
        investorRfid: r.investor.investorRfid,
        investmentId: r.investment.id,
        internalRef: r.investment.internalRef,
        packageName: r.investment.package.name,
        accountLast4: null,
        accountDetailsChangedAt: null,
        accountDetailsNote: null,
        accountChangedAfterRaised: null,
        amount: r.principalUnlocked.toFixed(2),
        currency: PLATFORM_CURRENCY,
      });
    }
    return out;
  },
  execute: async (tx, ctx) => executeEarlyExit(tx, ctx),
  // Raising it changed nothing but its own rows, so withdrawing the request cancels the settlement and the company's approval stands.
  onWithdrawn: async (tx, ctx) => {
    await tx.maturitySettlement.updateMany({ where: { id: ctx.entityId, status: "pending_approval" }, data: { status: "cancelled", updatedAt: new Date() } });
  },
});

// ---------- reading, for admins ----------

const INCLUDE = {
  investor: { select: { id: true, fullName: true, investorRfid: true } },
  investment: { select: { id: true, internalRef: true, status: true, principal: true, maturityDate: true, originalMaturityDate: true } },
} satisfies Prisma.EarlyExitRequestInclude;
type Row = Prisma.EarlyExitRequestGetPayload<{ include: typeof INCLUDE }>;

function earlyExitStatusWhere(status: ListEarlyExitsQuery["status"]): Prisma.EarlyExitRequestWhereInput {
  if (status === "all") return {};
  if (status === "open") return { status: { in: [...OPEN_STATUSES] } };
  if (status === "awaiting_decision") return { status: { in: ["requested", "under_review"] } };
  return { status };
}

/**
 * The requests whose investment reference (BX-100037, or any part of it), investor name, email address or RFID contains the text; not case
 * sensitive, and `%` and `_` are ordinary characters (Prisma's `contains` would read them as wildcards, so this is SQL with an escaped pattern).
 */
export async function earlyExitIdsMatching(search: string): Promise<string[]> {
  const pattern = containsPattern(search);
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT e.id
    FROM early_exit_requests e
    JOIN investments i ON i.id = e.investment_id
    JOIN investor_profiles ip ON ip.id = e.investor_id
    JOIN users u ON u.id = ip.user_id
    WHERE i.internal_ref ILIKE ${pattern} OR ip.full_name ILIKE ${pattern} OR ip.investor_rfid ILIKE ${pattern} OR u.email ILIKE ${pattern}`;
  return rows.map((r) => r.id);
}

/** `matchingIds`: the result of `earlyExitIdsMatching` when the list is being searched. */
export function buildEarlyExitsWhere(status: ListEarlyExitsQuery["status"], matchingIds?: string[]): Prisma.EarlyExitRequestWhereInput {
  const byStatus = earlyExitStatusWhere(status);
  return matchingIds ? { AND: [byStatus, { id: { in: matchingIds } }] } : byStatus;
}

export function countEarlyExitsAwaitingDecision(): Promise<number> {
  return prisma.earlyExitRequest.count({ where: buildEarlyExitsWhere("awaiting_decision") });
}

async function adminView(rows: Row[]) {
  const settlements: MaturitySettlement[] = await prisma.maturitySettlement.findMany({ where: { earlyExitRequestId: { in: rows.map((r) => r.id) }, status: { in: ["pending_approval", "settled"] } }, include: { deductions: { orderBy: { createdAt: "asc" } } } });
  const actors = await resolveActors(prisma, [...rows.map((r) => r.decidedBy), ...settlements.map((s) => s.raisedBy)]);
  const byRequest = new Map(settlements.map((s) => [s.earlyExitRequestId!, s as MaturitySettlement & { deductions: { category: string; amount: Prisma.Decimal; note: string }[] }]));
  const views = [];
  for (const r of rows) {
    const s = byRequest.get(r.id);
    views.push({
      id: r.id,
      status: r.status,
      investor: { id: r.investor.id, fullName: r.investor.fullName, rfid: r.investor.investorRfid },
      investment: { id: r.investment.id, internalRef: r.investment.internalRef, status: r.investment.status, principal: r.investment.principal.toFixed(2), maturityDate: r.investment.maturityDate ? isoDay(r.investment.maturityDate) : null, originalMaturityDate: r.investment.originalMaturityDate ? isoDay(r.investment.originalMaturityDate) : null },
      message: r.investorMessage,
      decisionNote: r.decisionNote,
      conditions: r.conditions,
      deferredUntil: r.deferredUntil ? isoDay(r.deferredUntil) : null,
      decidedBy: actorOf(r.decidedBy, actors),
      decidedAt: r.decidedAt?.toISOString() ?? null,
      settlement: s ? { ...(await settlementView(s, actors)), deductions: s.deductions.map((d) => ({ category: d.category, amount: d.amount.toFixed(2), note: d.note })) } : null,
      createdAt: r.createdAt.toISOString(),
    });
  }
  return views;
}

export async function listEarlyExits(query: ListEarlyExitsQuery) {
  await settleRejectedSettlements();
  const where = buildEarlyExitsWhere(query.status, query.search ? await earlyExitIdsMatching(query.search) : undefined);
  const [total, rows] = await Promise.all([
    prisma.earlyExitRequest.count({ where }),
    prisma.earlyExitRequest.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: "asc" }, { id: "asc" }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
  ]);
  return { requests: await adminView(rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getEarlyExit(id: string) {
  await settleRejectedSettlements();
  const row = await prisma.earlyExitRequest.findUnique({ where: { id }, include: INCLUDE });
  if (!row) throw new NotFoundError("Request");
  return { request: (await adminView([row]))[0] };
}
