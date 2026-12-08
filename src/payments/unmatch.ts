import { prisma } from "../lib/prisma";
import type { Prisma } from "../generated/prisma/client";
import { BadRequestError, ConflictError, NotFoundError } from "../errors/AppError";
import { postTransaction } from "../ledger/service";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { auditLog } from "../lib/auditLog";
import {
  registerApprovalAction,
  type ApprovalDb,
  type ApprovalExecutionContext,
  type ApprovalExecutionResult,
  type ApprovalSubject,
  type ApprovalSubjectEntry,
} from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { ACTIVATION_APPROVER_ROLES } from "../investments/activation";
import { enqueueDispatch, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { PAYMENTS_ADMIN_ROLES, PLATFORM_LEDGER_OWNER_ID, REFUND_IN_PROGRESS_STATUSES, SYSTEM_ACTOR_ID } from "../config/constants";
import { PRE_ACTIVATION_FUNDED_STATUS_SET, appendNote, detachDepositFromInvestment, lockInvestment } from "./detach";
import { approvalDeciderActor } from "../investments/events";

/**
 * Taking a matched deposit back off its investment — before the investment activates. An admin who
 * attached a deposit to the wrong investment (or whose match turned out wrong) proposes the unmatch;
 * a second approver confirms it ("reconciliation:unmatch", the same roles as a manual match), unless
 * the super admin proposes, which executes at once. Everything it does is one transaction, under the
 * locks every deposit path takes in the same order (the deposit's row, then the investment's):
 *
 *   - the deposit comes off the investment through payments/detach.ts — the very code a bank reversal
 *     runs: its funds-received posting is reversed, any pending activation request cancelled, the
 *     received amount recomputed from the deposits that stay applied and the investment re-evaluated
 *     (back to waiting for its payment if none do);
 *   - the money goes back into suspense with a fresh hold, so it is unattributed again;
 *   - the reconciliation becomes `mismatched` with the reason `unmatched_by_admin` and the admin's
 *     note, tied to no investment, so it can be matched elsewhere or refunded like any held deposit.
 *
 * An activated investment is refused: its capital is already deployed and locked in, and undoing that
 * is a separate decision (see CLAUDE.md's reversal-after-activation entry).
 */

const UNMATCH_RAISER_ROLES = PAYMENTS_ADMIN_ROLES;
const UNMATCH_APPROVER_ROLES = ACTIVATION_APPROVER_ROLES;

interface UnmatchPayload {
  note: string;
  investmentId: string;
}

function isUnmatchPayload(payload: unknown): payload is UnmatchPayload {
  return typeof payload === "object" && payload !== null && typeof (payload as { note?: unknown }).note === "string";
}

/** A plain-language phrase for why this investment's deposit can't be taken back. */
function whyNotUnmatchable(internalRef: string, status: string): string {
  switch (status) {
    case "active":
    case "matured":
      return `Investment ${internalRef} is already active, so the money has been put to work and this deposit can no longer be taken back off it.`;
    case "withdrawn":
    case "cancelled":
      return `Investment ${internalRef} has already been closed, so this deposit can no longer be taken back off it.`;
    default:
      return `Investment ${internalRef} has not received this payment yet, so there is nothing to take back.`;
  }
}

async function computeUnmatchFingerprint(tx: Prisma.TransactionClient, reconciliationId: string): Promise<string> {
  const reconciliation = await tx.reconciliation.findUnique({
    where: { id: reconciliationId },
    select: { status: true, investmentId: true, paymentTransaction: { select: { settlesId: true } } },
  });
  return reconciliation ? `${reconciliation.status}:${reconciliation.investmentId ?? "none"}:${reconciliation.paymentTransaction.settlesId ?? "none"}` : "missing";
}

async function describeUnmatch(reconciliationId: string, payload: unknown): Promise<Record<string, unknown> | null> {
  const reconciliation = await prisma.reconciliation.findUnique({
    where: { id: reconciliationId },
    include: { paymentTransaction: true, investment: { select: { internalRef: true, status: true, investor: { select: { fullName: true, user: { select: { email: true } } } } } } },
  });
  if (!reconciliation) return null;
  return {
    reconciliationStatus: reconciliation.status,
    depositAmount: reconciliation.paymentTransaction.amount.toFixed(2),
    depositCurrency: reconciliation.paymentTransaction.currency,
    airwallexRef: reconciliation.paymentTransaction.airwallexRef,
    payerReference: reconciliation.paymentTransaction.payerReference,
    matchedInvestmentRef: reconciliation.investment?.internalRef ?? null,
    matchedInvestmentStatus: reconciliation.investment?.status ?? null,
    matchedInvestorName: reconciliation.investment?.investor.fullName ?? null,
    matchedInvestorEmail: reconciliation.investment?.investor.user.email ?? null,
    note: isUnmatchPayload(payload) ? payload.note : null,
  };
}

/** Who each unmatch request is about: the investor and investment the deposit is attached to now (or
 * was, when the request names it), and the deposit's amount. Batched: two queries. */
async function resolveUnmatchSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const reconciliations = await db.reconciliation.findMany({
    where: { id: { in: [...new Set(entries.map((e) => e.entityId))] } },
    include: { paymentTransaction: true },
  });
  const byId = new Map(reconciliations.map((r) => [r.id, r]));
  const investmentIds = new Set<string>();
  for (const e of entries) {
    const named = (e.payload as { investmentId?: unknown } | null)?.investmentId;
    const id = typeof named === "string" ? named : byId.get(e.entityId)?.investmentId;
    if (id) investmentIds.add(id);
  }
  const investments = investmentIds.size
    ? await db.investment.findMany({
        where: { id: { in: [...investmentIds] } },
        include: { investor: { select: { fullName: true, investorRfid: true, user: { select: { email: true } } } }, package: { select: { name: true } } },
      })
    : [];
  const investmentById = new Map(investments.map((i) => [i.id, i]));

  const result = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const reconciliation = byId.get(entry.entityId);
    const named = (entry.payload as { investmentId?: unknown } | null)?.investmentId;
    const investment = investmentById.get(typeof named === "string" ? named : (reconciliation?.investmentId ?? ""));
    result.set(entry.key, {
      investorId: investment?.investorId ?? null,
      investorName: investment?.investor.fullName ?? null,
      investorEmail: investment?.investor.user.email ?? null,
      investorRfid: investment?.investor.investorRfid ?? null,
      investmentId: investment?.id ?? null,
      internalRef: investment?.internalRef ?? null,
      packageName: investment?.package.name ?? null,
      accountLast4: null,
      accountDetailsChangedAt: null,
      accountDetailsNote: null,
      accountChangedAfterRaised: null,
      amount: reconciliation?.paymentTransaction.amount.toFixed(2) ?? null,
      currency: reconciliation?.paymentTransaction.currency ?? null,
    });
  }
  return result;
}

async function executeUnmatch(tx: Prisma.TransactionClient, ctx: ApprovalExecutionContext): Promise<ApprovalExecutionResult> {
  if (!isUnmatchPayload(ctx.payload)) throw new ConflictError("This request is missing the reason for taking the deposit back.");
  const { note } = ctx.payload;

  // Locks first, in the order every deposit path takes them: the deposit's own row, then the
  // investment's. Everything below is read and decided under both.
  const unlocked = await tx.reconciliation.findUnique({ where: { id: ctx.entityId }, select: { paymentTransactionId: true, investmentId: true } });
  if (!unlocked) throw new NotFoundError("Reconciliation");
  await tx.$queryRaw`SELECT id FROM payment_transactions WHERE id = ${unlocked.paymentTransactionId}::uuid FOR UPDATE`;
  if (!unlocked.investmentId) throw new ConflictError("This deposit is not matched to an investment, so there is nothing to take back.");
  const lockedInvestment = await lockInvestment(tx, unlocked.investmentId);

  const reconciliation = await tx.reconciliation.findUniqueOrThrow({ where: { id: ctx.entityId }, include: { paymentTransaction: true } });
  const deposit = reconciliation.paymentTransaction;
  if (
    (reconciliation.status !== "matched" && reconciliation.status !== "resolved") ||
    reconciliation.investmentId !== lockedInvestment.id ||
    deposit.settlesId !== lockedInvestment.id ||
    deposit.status !== "completed"
  ) {
    throw new ConflictError("This deposit is no longer matched to that investment, so there is nothing to take back.");
  }

  const investment = lockedInvestment;
  if (!PRE_ACTIVATION_FUNDED_STATUS_SET.has(investment.status)) {
    throw new ConflictError(whyNotUnmatchable(investment.internalRef, investment.status));
  }
  const refund = await tx.refund.findFirst({
    where: { investmentId: investment.id, source: "investment", status: { in: REFUND_IN_PROGRESS_STATUSES } },
    select: { id: true },
  });
  if (refund) {
    throw new ConflictError(`A refund of investment ${investment.internalRef}'s payment is in progress, so this deposit can't be taken back off it until that is resolved.`);
  }

  const ledgerActors = await approvalLedgerActors(tx, ctx.requestId);
  const detached = await detachDepositFromInvestment(tx, {
    ledgerActors,
    paymentTransaction: deposit,
    investment,
    mode: "unmatch",
    statusIfNoneRemain: "pending_funding",
    reasonForCancelledApprovals: "The payment this request was raised for was taken back off the investment, so it can no longer be approved.",
    // The admin who decided this unmatch, or the super admin when they did it directly — never the system.
    actor: await approvalDeciderActor(tx, ctx.requestId),
  });

  // Unattributed money again, held aside like any deposit nobody has claimed. Keyed to this request: a
  // deposit can be held, matched, taken back and held again, and each hold is its own entry.
  await postTransaction(tx, {
    idempotencyKey: `deposit_held_in_suspense:${reconciliation.id}:${ctx.requestId}`,
    type: "deposit_held_in_suspense",
    ...ledgerActors,
    sourceType: "reconciliation",
    sourceId: reconciliation.id,
    reference: deposit.payerReference ?? undefined,
    remarks: `Deposit ${deposit.airwallexRef ?? deposit.id} ($${deposit.amount.toFixed(2)} ${deposit.currency}) taken back off investment ${investment.internalRef} by an administrator and held in suspense, unattributed. Reason given: ${note}`,
    postings: [
      { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense", direction: "debit", amount: deposit.amount },
      { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment", direction: "credit", amount: deposit.amount },
    ],
  });

  await tx.reconciliation.update({
    where: { id: reconciliation.id },
    data: {
      status: "mismatched",
      unmatchedReason: "unmatched_by_admin",
      investmentId: null,
      resolvedBy: null,
      reconciledAt: null,
      notes: appendNote(reconciliation.notes, `Taken back off investment ${investment.internalRef} by an administrator. Reason given: ${note}`),
    },
  });

  const decision = await tx.approvalDecision.findFirst({ where: { approvalRequestId: ctx.requestId, decision: "approved" }, orderBy: { createdAt: "desc" } });
  await auditLog(tx, {
    actor: decision?.decidedBy ?? SYSTEM_ACTOR_ID,
    action: "reconciliation_unmatched",
    entity: "reconciliation",
    entityId: reconciliation.id,
    details: {
      investmentId: investment.id,
      paymentTransactionId: deposit.id,
      approvalRequestId: ctx.requestId,
      note,
      amount: detached.detachedAmount.toFixed(2),
      investmentStatusAfter: detached.investment.status,
      cancelledActivationRequests: detached.cancelledApprovals,
    },
  });

  // Money sits unattributed again and nothing in an approval queue shows it, so finance is told, as
  // for any deposit that arrives with no owner.
  const recipients = await getPaymentsAdminRecipientUserIds(tx);
  const told = await notifyMany(tx, { type: "payments.deposit_unmatched", userIds: recipients, payload: { reconciliationId: reconciliation.id } });
  return { notificationIds: [...detached.notificationIds, ...told.notificationIds] };
}

registerApprovalAction({
  entityType: "reconciliation",
  action: "unmatch",
  movesMoney: true,
  summary:
    "Takes a matched deposit back off its investment before the investment activates: reverses the payment recorded for it, returns the money to suspense and leaves the deposit free to be matched elsewhere or refunded.",
  raiserRoles: UNMATCH_RAISER_ROLES,
  approverRoles: UNMATCH_APPROVER_ROLES,
  computeFingerprint: computeUnmatchFingerprint,
  describe: describeUnmatch,
  resolveSubjects: resolveUnmatchSubjects,
  execute: executeUnmatch,
  // Proposing changes nothing, so withdrawing needs no undoing; whether an unmatch is pending is
  // read live from the request's status.
  onWithdrawn: async () => {},
});

/**
 * Proposes taking a matched deposit back off its investment (executes at once when the super admin
 * proposes). Validates what can be known up front — the deposit is matched and applied, its
 * investment has not activated, no other unmatch is pending — and refuses an activated investment
 * with a plain message. The deposit's row and the reconciliation's are locked for the whole raise, so
 * two simultaneous proposals cannot both pass the pending check. The execute step re-checks all of it
 * under its own locks.
 */
export async function proposeUnmatch(adminId: string, adminRoles: string[], reconciliationId: string, note: string, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  const trimmed = note.trim();
  if (!trimmed) throw new BadRequestError("Say why this deposit is being taken back off its investment.");

  const { dto, notificationIds, afterCommit } = await prisma.$transaction(async (tx) => {
    const unlocked = await tx.reconciliation.findUnique({ where: { id: reconciliationId }, select: { paymentTransactionId: true } });
    if (!unlocked) throw new NotFoundError("Reconciliation");
    await tx.$queryRaw`SELECT id FROM payment_transactions WHERE id = ${unlocked.paymentTransactionId}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM reconciliations WHERE id = ${reconciliationId}::uuid FOR UPDATE`;

    const reconciliation = await tx.reconciliation.findUniqueOrThrow({ where: { id: reconciliationId }, include: { paymentTransaction: true } });
    if ((reconciliation.status !== "matched" && reconciliation.status !== "resolved") || !reconciliation.investmentId || reconciliation.paymentTransaction.settlesId !== reconciliation.investmentId) {
      throw new ConflictError("This deposit is not matched to an investment, so there is nothing to take back.");
    }
    const investment = await tx.investment.findUniqueOrThrow({ where: { id: reconciliation.investmentId } });
    if (!PRE_ACTIVATION_FUNDED_STATUS_SET.has(investment.status)) {
      throw new ConflictError(whyNotUnmatchable(investment.internalRef, investment.status));
    }
    const pending = await tx.approvalRequest.findFirst({ where: { entityType: "reconciliation", entityId: reconciliationId, action: "unmatch", status: "pending" }, select: { id: true } });
    if (pending) {
      throw new ConflictError(`Taking this deposit back is already awaiting a second admin's confirmation (approval request ${pending.id}).`);
    }

    return raiseApprovalRequestInTx(
      tx,
      adminId,
      adminRoles,
      {
        entityType: "reconciliation",
        action: "unmatch",
        entityId: reconciliationId,
        payload: { note: trimmed, investmentId: investment.id },
        requestedAmount: reconciliation.paymentTransaction.amount.toString(),
        remarks: `Take deposit ${reconciliation.paymentTransaction.airwallexRef ?? reconciliation.paymentTransactionId} ($${reconciliation.paymentTransaction.amount.toFixed(2)} ${reconciliation.paymentTransaction.currency}) back off investment ${investment.internalRef}. Reason: ${trimmed}`,
      },
      meta,
    );
  });
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  return { approvalRequest: dto };
}
