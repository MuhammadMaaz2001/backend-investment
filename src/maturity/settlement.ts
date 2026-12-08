import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import type { Investment, MaturitySettlement } from "../generated/prisma/client";
import { ConflictError, NotFoundError, ValidationError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { postTransaction, type PostingInput } from "../ledger/service";
import { splitAmountByWeight } from "../ledger/rounding";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { registerApprovalAction, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry } from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { enqueueDispatch } from "../notifications/service";
import { MATURITY_APPROVER_ROLES, PAYMENTS_ADMIN_ROLES, PLATFORM_CURRENCY, PLATFORM_LEDGER_OWNER_ID } from "../config/constants";
import { nextCadenceEndOnOrAfter } from "../payouts/cadence";
import type { RaiseSettlementInput } from "./adminSchema";
import { BRAND } from "../config/brand";

/**
 * Settling an investment at maturity (Slice 5). An admin raises it, a second admin (or the super admin directly, with the step-up code)
 * approves it; nothing happens at maturity by itself. One approval does three things, in one database transaction, each its own
 * balanced ledger transaction keyed to the settlement:
 *
 *   principal_unlock   DR investor locked_principal / CR investor withdrawable          the principal P becomes the investor's to withdraw
 *   buffer_released    DR investor profit_buffer    / CR platform bricketx_share        the buffer B is never paid to the investor: it goes to the company
 *   advance_recovered  DR investor withdrawable D, DR platform bricketx_funding A
 *                      / CR investor payout_advance A, CR category_allocation D         the unrecovered advance A is cleared. D (what the admin
 *                                                                                       chose to deduct from principal, 0..A) leaves the investor's
 *                                                                                       withdrawable and the company's funding is repaid from the pool,
 *                                                                                       exactly as an advance repaid out of profit is; A - D is
 *                                                                                       written off against the company's funding
 *
 * The investor's amount due is P - D. They see that figure and nothing of B, A, D or the reason (an admin-only text kept on the row).
 * Everything is read fresh at raise and again at approval: a change in between (a late accrual, a reversal) refuses the approval.
 */

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;
const ZERO = new Prisma.Decimal(0);
const DAY_MS = 24 * 60 * 60 * 1000;
const dayNumber = (d: Date) => Math.floor(d.getTime() / DAY_MS);
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const usd = (d: Prisma.Decimal) => `${PLATFORM_CURRENCY} ${d.toFixed(2)}`;

export interface Blocker {
  code: "not_matured" | "settlement_exists" | "no_dates" | "period_not_ready" | "period_missing" | "period_reversal_waiting" | "ledger_short";
  message: string;
  /** For a blocker that is about profit periods: the first and last day it needs a published, applied period for. */
  from?: string;
  to?: string;
}

/** The buffer and advance an investment holds right now: those after its latest live distribution. */
export async function currentReturnFigures(db: Db, investmentId: string): Promise<{ buffer: Prisma.Decimal; advance: Prisma.Decimal }> {
  const latest = await db.distribution.findFirst({
    where: { investmentId, status: { not: "reversed" } },
    orderBy: { profitPeriod: { periodEnd: "desc" } },
    select: { bufferAfter: true, advanceAfter: true },
  });
  return { buffer: latest?.bufferAfter ?? ZERO, advance: latest?.advanceAfter ?? ZERO };
}

/**
 * Why this investment cannot be settled yet, in words for an admin; empty when it can. Every profit period that touches the days it
 * earned (its start date to the day before maturity) must be published, fully accrued and have no reversal waiting, and together they
 * must cover every one of those days: the buffer and the advance are only final once its last period is in.
 */
export async function settlementBlockers(db: Db, inv: Pick<Investment, "id" | "status" | "packageId" | "investorId" | "startDate" | "maturityDate" | "principal">): Promise<Blocker[]> {
  const blockers: Blocker[] = [];
  if (inv.status !== "matured") blockers.push({ code: "not_matured", message: "This investment has not matured yet, so it cannot be settled." });
  if (await db.maturitySettlement.findFirst({ where: { investmentId: inv.id, status: { in: ["pending_approval", "settled"] } }, select: { id: true } })) {
    blockers.push({ code: "settlement_exists", message: "A settlement for this investment is already waiting for approval or has been made." });
  }
  if (!inv.startDate || !inv.maturityDate) {
    blockers.push({ code: "no_dates", message: "This investment has no start or maturity date, so its earning days cannot be worked out." });
    return blockers;
  }

  const lastEarningDay = new Date(inv.maturityDate.getTime() - DAY_MS);
  const periods = await db.profitPeriod.findMany({
    where: { packageId: inv.packageId, status: { not: "reversed" }, periodEnd: { gte: inv.startDate }, periodStart: { lte: lastEarningDay } },
    orderBy: { periodStart: "asc" },
    select: { id: true, periodStart: true, periodEnd: true, status: true, accrualCompletedAt: true, reversalApprovalRequestId: true },
  });
  const pendingReversals = new Set(
    (await db.approvalRequest.findMany({ where: { id: { in: periods.map((p) => p.reversalApprovalRequestId).filter((v): v is string => Boolean(v)) }, status: "pending" }, select: { id: true } })).map((r) => r.id),
  );
  const covered: { start: number; end: number }[] = [];
  for (const p of periods) {
    const label = `${isoDay(p.periodStart)} to ${isoDay(p.periodEnd)}`;
    if (p.status !== "published" || !p.accrualCompletedAt) {
      blockers.push({ code: "period_not_ready", message: `The profit period ${label} has not been published and fully accrued yet.`, from: isoDay(p.periodStart), to: isoDay(p.periodEnd) });
    } else if (p.reversalApprovalRequestId && pendingReversals.has(p.reversalApprovalRequestId)) {
      blockers.push({ code: "period_reversal_waiting", message: `The profit period ${label} has a reversal waiting for a decision.`, from: isoDay(p.periodStart), to: isoDay(p.periodEnd) });
    } else {
      covered.push({ start: dayNumber(p.periodStart), end: dayNumber(p.periodEnd) });
    }
  }
  // Every earning day must lie in one of the periods that are ready.
  let next = dayNumber(inv.startDate);
  const last = dayNumber(lastEarningDay);
  for (const span of covered) {
    if (span.start > next) break;
    next = Math.max(next, span.end + 1);
  }
  if (next <= last && !blockers.some((b) => b.code === "period_not_ready" || b.code === "period_reversal_waiting")) {
    blockers.push({ code: "period_missing", message: `No profit period has been published for the days from ${isoDay(new Date(next * DAY_MS))} to ${isoDay(lastEarningDay)} yet.`, from: isoDay(new Date(next * DAY_MS)), to: isoDay(lastEarningDay) });
  }

  const locked = await db.ledgerAccount.findUnique({
    where: { ownerType_ownerId_accountType_currency: { ownerType: "investor", ownerId: inv.investorId, accountType: "locked_principal", currency: PLATFORM_CURRENCY } },
    select: { balance: true },
  });
  if (!locked || locked.balance.lt(inv.principal)) {
    blockers.push({ code: "ledger_short", message: "The investor's locked principal in the ledger is lower than this investment's principal, so it cannot be unlocked. Ask the finance team to check the ledger." });
  }
  return blockers;
}

export async function previewSettlement(investmentId: string) {
  const inv = await prisma.investment.findUnique({ where: { id: investmentId } });
  if (!inv) throw new NotFoundError("Investment");
  const figures = await currentReturnFigures(prisma, investmentId);
  const blockers = await settlementBlockers(prisma, inv);
  return {
    investmentId,
    ready: blockers.length === 0,
    blockers,
    principal: inv.principal.toFixed(2),
    bufferToBricketX: figures.buffer.toFixed(2),
    advanceOutstanding: figures.advance.toFixed(2),
    maxAdvanceDeduction: figures.advance.toFixed(2),
  };
}

/** A settlement whose approval was rejected is marked rejected the next time anyone looks (there is no rejection hook), freeing the investment for another. */
export async function settleRejectedSettlements(): Promise<void> {
  await prisma.$executeRaw`
    UPDATE maturity_settlements SET status = 'rejected', updated_at = ${new Date()}
    WHERE status = 'pending_approval'
      AND approval_request_id IN (SELECT id FROM approval_requests WHERE status = 'rejected')
  `;
}

// ---------- raising ----------

export interface SettlementActor {
  adminId: string;
  roles: string[];
  ip?: string | null;
}

export async function raiseSettlement(actor: SettlementActor, investmentId: string, input: RaiseSettlementInput) {
  await settleRejectedSettlements();
  const deduction = new Prisma.Decimal(input.advanceDeduction ?? "0");
  const reason = input.reason?.trim() || null;
  if (deduction.gt(0) && !reason) throw new ValidationError({ field: "reason", message: "Say why part of the advance is being taken from the principal." });

  let outcome: { settlementId: string; approvalRequestId: string; notificationIds: string[]; afterCommit?: () => Promise<void> };
  try {
    outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM investments WHERE id = ${investmentId}::uuid FOR UPDATE`;
      const inv = await tx.investment.findUnique({ where: { id: investmentId } });
      if (!inv) throw new NotFoundError("Investment");
      const blockers = await settlementBlockers(tx, inv);
      if (blockers.length > 0) throw new ConflictError(blockers[0].message);
      const figures = await currentReturnFigures(tx, investmentId);
      if (deduction.gt(figures.advance)) {
        throw new ValidationError({ field: "advanceDeduction", message: `Only ${usd(figures.advance)} of ${BRAND.company}'s advance is still unrecovered, so no more than that can be taken from the principal.`, outstanding: figures.advance.toFixed(2) });
      }
      if (deduction.gte(inv.principal)) throw new ValidationError({ field: "advanceDeduction", message: "The deduction cannot take the whole of the principal." });

      const now = new Date();
      const approvalRequestId = randomUUID();
      const settlement = await tx.maturitySettlement.create({
        data: {
          investmentId,
          investorId: inv.investorId,
          kind: "maturity",
          principalUnlocked: inv.principal,
          bufferReleased: figures.buffer,
          advanceOutstanding: figures.advance,
          advanceDeducted: deduction,
          advanceWrittenOff: figures.advance.minus(deduction),
          advanceReason: deduction.gt(0) ? reason : null,
          exitDeductionsTotal: ZERO,
          amountDue: inv.principal.minus(deduction),
          effectiveDate: inv.maturityDate!,
          approvalRequestId,
          raisedBy: actor.adminId,
          createdAt: now,
          updatedAt: now,
        },
      });
      await auditLog(tx, {
        actor: actor.adminId,
        action: "maturity_settlement_raised",
        entity: "maturity_settlement",
        entityId: settlement.id,
        details: { investmentId, approvalRequestId, deducting: deduction.gt(0) },
        ip: actor.ip ?? undefined,
      });
      const approval = await raiseApprovalRequestInTx(
        tx,
        actor.adminId,
        actor.roles,
        {
          requestId: approvalRequestId,
          entityType: "maturity_settlement",
          action: "settle",
          entityId: settlement.id,
          requestedAmount: inv.principal.toString(),
          remarks: `Settle investment ${inv.internalRef} at maturity: unlock ${usd(inv.principal)} of principal for the investor.`,
          payload: { settlementId: settlement.id, investmentId, kind: "maturity", principal: inv.principal.toFixed(2), amountDue: settlement.amountDue.toFixed(2) },
        },
        { ip: actor.ip },
      );
      return { settlementId: settlement.id, approvalRequestId, notificationIds: approval.notificationIds, afterCommit: approval.afterCommit };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError("A settlement for this investment is already waiting for approval or has been made.");
    throw err;
  }
  await enqueueDispatch(outcome.notificationIds);
  await runAfterCommit(outcome.afterCommit);
  return { settlement: (await getSettlement(outcome.settlementId)).settlement, approvalRequestId: outcome.approvalRequestId };
}

// ---------- executing (inside the approval's transaction) ----------

/** The categories' shares of an amount, by the investment's snapshot weights (as activation and every payout split it). */
export async function poolShares(tx: Tx, investmentId: string, amount: Prisma.Decimal) {
  const allocations = await tx.investmentAllocation.findMany({ where: { investmentId }, orderBy: { categoryId: "asc" } });
  if (allocations.length === 0) throw new Error("This investment has no category allocation snapshot, so a movement out of its pool cannot be split.");
  return splitAmountByWeight(amount, allocations.map((a) => ({ key: a.categoryId, weight: a.weight })));
}

async function executeSettlement(tx: Tx, ctx: ApprovalExecutionContext): Promise<void> {
  const settlement = await tx.maturitySettlement.findUnique({ where: { id: ctx.entityId } });
  if (!settlement) throw new NotFoundError("Settlement");
  if (settlement.approvalRequestId !== ctx.requestId) throw new ConflictError("This approval is not the one raised for this settlement.");
  if (settlement.status !== "pending_approval") throw new ConflictError("This settlement is no longer waiting for approval.");
  if (settlement.kind !== "maturity") throw new ConflictError("This is not a settlement at maturity.");

  await tx.$queryRaw`SELECT id FROM investments WHERE id = ${settlement.investmentId}::uuid FOR UPDATE`;
  const inv = await tx.investment.findUniqueOrThrow({ where: { id: settlement.investmentId } });
  const figures = await currentReturnFigures(tx, inv.id);
  if (!figures.buffer.equals(settlement.bufferReleased) || !figures.advance.equals(settlement.advanceOutstanding) || !inv.principal.equals(settlement.principalUnlocked)) {
    throw new ConflictError("This investment's figures have changed since the settlement was raised. Cancel it and raise it again.");
  }
  // Everything but the settlement's own pending row must still allow it.
  const blockers = (await settlementBlockers(tx, inv)).filter((b) => b.code !== "settlement_exists");
  if (blockers.length > 0) throw new ConflictError(blockers[0].message);

  const decider = (await tx.approvalDecision.findFirst({ where: { approvalRequestId: ctx.requestId, decision: "approved" }, orderBy: { createdAt: "desc" }, select: { decidedBy: true } }))?.decidedBy ?? settlement.raisedBy;
  await postSettlement(tx, settlement, inv, decider, ctx.requestId);
}

/**
 * The postings and the state change of a settlement whose figures are final, in the caller's transaction (see the module comment). Used
 * when a maturity settlement is approved, and when an approved early exit's settlement runs once the last profit period is in.
 * Early-exit deductions (the investor pays them out of the principal) are a fourth entry: DR investor withdrawable / CR platform
 * bricketx_share, so what the company keeps is its own income and the identity of the pool still holds.
 */
export async function postSettlement(tx: Tx, settlement: MaturitySettlement, inv: Investment, decidedBy: string, approvalRequestId: string): Promise<void> {
  const investorOwner = { ownerType: "investor" as const, ownerId: inv.investorId };
  const platform = { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID };
  const P = settlement.principalUnlocked;
  const B = settlement.bufferReleased;
  const A = settlement.advanceOutstanding;
  const D = settlement.advanceDeducted;
  // Every entry is booked under the approval that decided this settlement (an early exit's runs later, from the daily pass, but is still its approval's).
  const base = { sourceType: "settlement" as const, sourceId: settlement.id, reference: inv.internalRef, ...(await approvalLedgerActors(tx, approvalRequestId)) };
  const lead = settlement.kind === "maturity" ? "matured" : "was exited early";

  const unlock = await postTransaction(tx, {
    ...base,
    idempotencyKey: `principal_unlock:${settlement.id}`,
    type: "principal_unlock",
    remarks: `Investment ${inv.internalRef} ${lead}: its ${usd(P)} of principal is no longer locked and is now the investor's to withdraw.`,
    postings: [
      { ...investorOwner, accountType: "locked_principal", direction: "debit", amount: P },
      { ...investorOwner, accountType: "withdrawable", direction: "credit", amount: P },
    ],
  });

  let bufferTx: string | null = null;
  if (B.gt(0)) {
    bufferTx = (
      await postTransaction(tx, {
        ...base,
        idempotencyKey: `buffer_released:${settlement.id}`,
        type: "buffer_released",
        remarks: `Investment ${inv.internalRef} ${lead}: the ${usd(B)} held back above the investor's return range stays with ${BRAND.company} and is not paid to the investor.`,
        postings: [
          { ...investorOwner, accountType: "profit_buffer", direction: "debit", amount: B },
          { ...platform, accountType: "bricketx_share", direction: "credit", amount: B },
        ],
      })
    ).transaction.id;
  }

  let advanceTx: string | null = null;
  if (A.gt(0)) {
    const postings: PostingInput[] = [
      { ...platform, accountType: "bricketx_funding", direction: "debit", amount: A },
      { ...investorOwner, accountType: "payout_advance", direction: "credit", amount: A },
    ];
    if (D.gt(0)) {
      postings.push({ ...investorOwner, accountType: "withdrawable", direction: "debit", amount: D });
      for (const share of await poolShares(tx, inv.id, D)) {
        if (!share.amount.isZero()) postings.push({ ownerType: "category", ownerId: share.key, accountType: "category_allocation", direction: "credit", amount: share.amount });
      }
    }
    advanceTx = (
      await postTransaction(tx, {
        ...base,
        idempotencyKey: `advance_recovered:${settlement.id}`,
        type: "advance_recovered",
        remarks: D.gt(0)
          ? `Investment ${inv.internalRef} ${lead}: ${usd(D)} of the money ${BRAND.company} advanced was taken from the investor's principal${A.gt(D) ? ` and the remaining ${usd(A.minus(D))} was written off` : ""}.`
          : `Investment ${inv.internalRef} ${lead}: the ${usd(A)} ${BRAND.company} advanced was not recovered and has been written off; the investor's principal is untouched.`,
        postings,
      })
    ).transaction.id;
  }

  const X = settlement.exitDeductionsTotal;
  let deductionsTx: string | null = null;
  if (X.gt(0)) {
    deductionsTx = (
      await postTransaction(tx, {
        ...base,
        idempotencyKey: `early_exit_deductions:${settlement.id}`,
        type: "early_exit_deductions",
        remarks: `Investment ${inv.internalRef} was exited early: ${usd(X)} of costs and adjustments allowed by the agreement were taken from the principal before it was paid out.`,
        postings: [
          { ...investorOwner, accountType: "withdrawable", direction: "debit", amount: X },
          { ...platform, accountType: "bricketx_share", direction: "credit", amount: X },
        ],
      })
    ).transaction.id;
  }

  const now = new Date();
  const moved = await tx.maturitySettlement.updateMany({
    where: { id: settlement.id, status: "pending_approval" },
    data: {
      status: "settled",
      settledAt: now,
      unlockLedgerTransactionId: unlock.transaction.id,
      bufferLedgerTransactionId: bufferTx,
      advanceLedgerTransactionId: advanceTx,
      deductionsLedgerTransactionId: deductionsTx,
      updatedAt: now,
    },
  });
  if (moved.count === 0) throw new ConflictError("This settlement is no longer waiting for approval.");
  await auditLog(tx, {
    actor: decidedBy,
    action: "maturity_settled",
    entity: "maturity_settlement",
    entityId: settlement.id,
    details: { investmentId: inv.id, kind: settlement.kind, approvalRequestId, amountDue: settlement.amountDue.toFixed(2) },
  });
}

// ---------- where a settlement stands ----------

/**
 * pending_approval           raised, waiting for its approval (a maturity settlement stays here until decided)
 * awaiting_profit_period     an early exit whose approval has been given: the exit is in effect, and the settlement completes by itself once the profit
 *                            period(s) covering its earning days are published and applied (`waiting` says which days)
 * completing                 approved and nothing left to wait for: the next maturity pass completes it
 * settled | rejected | cancelled
 */
export type SettlementPhase = "pending_approval" | "awaiting_profit_period" | "completing" | "settled" | "rejected" | "cancelled";
export interface ProfitPeriodWait {
  /** The first and last day that still need a published profit period. */
  from: string;
  to: string;
  /** The end date of the profit period that will cover them: the date the settlement can complete after (normally a quarter end). */
  periodEnd: string;
  message: string;
}

export async function settlementProgress(row: Pick<MaturitySettlement, "investmentId" | "kind" | "status" | "approvalRequestId">): Promise<{ phase: SettlementPhase; waiting: ProfitPeriodWait | null }> {
  if (row.status !== "pending_approval") return { phase: row.status, waiting: null };
  if (row.kind !== "early_exit" || !row.approvalRequestId) return { phase: "pending_approval", waiting: null };
  const approved = await prisma.approvalRequest.findFirst({ where: { id: row.approvalRequestId, status: "approved" }, select: { id: true } });
  if (!approved) return { phase: "pending_approval", waiting: null };

  const inv = await prisma.investment.findUniqueOrThrow({ where: { id: row.investmentId } });
  const wanted = (await settlementBlockers(prisma, inv)).filter((b) => b.from && b.to);
  if (wanted.length === 0) return { phase: "completing", waiting: null };
  const from = wanted.map((b) => b.from!).sort()[0];
  const to = wanted.map((b) => b.to!).sort().reverse()[0];
  // The period that will cover those days: one that already exists ends where it ends; where none does yet, it is the calendar quarter the last awaited day falls in.
  // With several, the amount is released after the last of them.
  const periodEnd = wanted
    .map((b) => (b.code === "period_missing" ? isoDay(nextCadenceEndOnOrAfter("quarterly", new Date(`${b.to!}T00:00:00Z`))) : b.to!))
    .sort()
    .reverse()[0];
  return {
    phase: "awaiting_profit_period",
    waiting: {
      from,
      to,
      periodEnd,
      message: `Waiting for the profit period ending ${periodEnd}, which covers ${from} to ${to}, to be published and applied. The settlement then completes by itself.`,
    },
  };
}

// ---------- reading ----------

type Row = MaturitySettlement;

export async function settlementView(row: Row, actors?: Map<string, { id: string; name: string | null; email: string | null }>) {
  const resolved = actors ?? (await resolveActors(prisma, [row.raisedBy]));
  const progress = await settlementProgress(row);
  return {
    id: row.id,
    investmentId: row.investmentId,
    kind: row.kind,
    status: row.status,
    phase: progress.phase,
    awaitingProfitPeriod: progress.waiting,
    principalUnlocked: row.principalUnlocked.toFixed(2),
    bufferReleased: row.bufferReleased.toFixed(2),
    advanceOutstanding: row.advanceOutstanding.toFixed(2),
    advanceDeducted: row.advanceDeducted.toFixed(2),
    advanceWrittenOff: row.advanceWrittenOff.toFixed(2),
    advanceReason: row.advanceReason,
    exitDeductionsTotal: row.exitDeductionsTotal.toFixed(2),
    amountDue: row.amountDue.toFixed(2),
    effectiveDate: isoDay(row.effectiveDate),
    approvalRequestId: row.approvalRequestId,
    raisedBy: actorOf(row.raisedBy, resolved),
    settledAt: row.settledAt?.toISOString() ?? null,
    closedOutAt: row.closedOutAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function getSettlement(id: string) {
  await settleRejectedSettlements();
  const row = await prisma.maturitySettlement.findUnique({ where: { id } });
  if (!row) throw new NotFoundError("Settlement");
  return { settlement: await settlementView(row) };
}

export async function getSettlementForInvestment(investmentId: string) {
  await settleRejectedSettlements();
  const row = await prisma.maturitySettlement.findFirst({ where: { investmentId, status: { in: ["pending_approval", "settled"] } } });
  return row ? settlementView(row) : null;
}

// ---------- approval registration ----------

async function computeSettlementFingerprint(tx: Tx, settlementId: string): Promise<string> {
  const s = await tx.maturitySettlement.findUnique({ where: { id: settlementId }, include: { investment: { select: { status: true, principal: true } } } });
  if (!s) return "missing";
  const figures = await currentReturnFigures(tx, s.investmentId);
  return [s.status, s.investment.status, s.investment.principal.toFixed(2), figures.buffer.toFixed(2), figures.advance.toFixed(2), s.advanceDeducted.toFixed(2)].join(":");
}

async function resolveSettlementSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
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
}

async function describeSettlement(settlementId: string): Promise<Record<string, unknown> | null> {
  const s = await prisma.maturitySettlement.findUnique({ where: { id: settlementId }, include: { investment: { select: { internalRef: true } }, investor: { select: { fullName: true } } } });
  if (!s) return null;
  return {
    kind: s.kind,
    internalRef: s.investment.internalRef,
    investorName: s.investor.fullName,
    principalUnlocked: s.principalUnlocked.toFixed(2),
    bufferToBricketX: s.bufferReleased.toFixed(2),
    advanceOutstanding: s.advanceOutstanding.toFixed(2),
    advanceDeductedFromPrincipal: s.advanceDeducted.toFixed(2),
    advanceWrittenOff: s.advanceWrittenOff.toFixed(2),
    reasonForDeduction: s.advanceReason,
    amountDueToInvestor: s.amountDue.toFixed(2),
    effectiveDate: isoDay(s.effectiveDate),
  };
}

registerApprovalAction({
  entityType: "maturity_settlement",
  action: "settle",
  movesMoney: true,
  summary:
    `Settles a matured investment: unlocks the investor's principal so it can be withdrawn or reinvested, keeps the buffer with ${BRAND.company} instead of paying it to the investor, and takes the chosen part of any unrecovered ${BRAND.companyWord} advance out of the principal. Nothing is paid out by this step.`,
  raiserRoles: PAYMENTS_ADMIN_ROLES,
  approverRoles: MATURITY_APPROVER_ROLES,
  computeFingerprint: computeSettlementFingerprint,
  describe: (entityId) => describeSettlement(entityId),
  resolveSubjects: resolveSettlementSubjects,
  execute: async (tx, ctx) => {
    await executeSettlement(tx, ctx);
  },
  // Raising it changed nothing but its own row, so withdrawing the request just cancels the settlement.
  onWithdrawn: async (tx, ctx) => {
    await tx.maturitySettlement.updateMany({ where: { id: ctx.entityId, status: "pending_approval" }, data: { status: "cancelled", updatedAt: new Date() } });
  },
});
