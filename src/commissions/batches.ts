import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { CommissionBatch, CommissionHoldReason, CommissionPayment } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { auditLog } from "../lib/auditLog";
import { AppError, ConflictError, NotFoundError } from "../errors/AppError";
import { COMMISSION_APPROVER_ROLES, PAYMENTS_ADMIN_ROLES, PLATFORM_CURRENCY, SYSTEM_ACTOR_ID } from "../config/constants";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { registerApprovalAction, type ApprovalDb, type ApprovalExecutionContext, type ApprovalSubject, type ApprovalSubjectEntry, NULL_APPROVAL_SUBJECT } from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { adminEventActor, approvalDeciderActor } from "../investments/events";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { createOutboundPaymentInTx } from "../payments/outbound";
import { destinationMatches, type DestinationFingerprint } from "../payments/destinationCheck";
import { startOfUtcDay } from "./dates";
import { AGENT_NOTIFIED_HOLD_REASONS, AUTO_CLEARING_HOLD_REASONS, COMMISSION_DESTINATION_PURPOSE, evaluatePaymentHold } from "./holds";
import { availableForOffset, setCommissionStatuses, liveCommissionTotal, paymentAmounts, recordedOffsets } from "./paymentState";
import { getCommissionSettings } from "./settings";
import { settlePaymentInTx } from "./settlement";
import type { RaiseBatchInput } from "./schema";

/**
 * Commission batches. Built into the one open DRAFT batch (the daily job and an admin's "build now" call `buildCommissionBatch`; neither takes a
 * date), raised once, approved once - the only moment commission becomes payable, and that sends nothing itself: it queues one transfer per
 * payment, which the outbound sender picks up and re-checks a few seconds later (commissions/settlement.ts).
 *
 *   draft -> (raise) pending_approval -> (approve) approved | (reject) rejected | (withdraw) withdrawn
 *
 * ONE PAYMENT PER AGENT PER BATCH: every commission of the agent that is accrued, past its payable date and not already in a payment goes into
 * it. Under the minimum payment (a setting, default 0) nothing is built and the commission waits. What an agent owes back from a commission that
 * was clawed back after it had been paid is taken off the payment (the offset); a payment may be nothing but offset, which settles at approval
 * with no transfer. A payment that cannot be sent is built anyway, HELD with the reason (holds.ts), so everyone can see it; one the system works
 * out for itself rejoins the draft once its cause is gone, one a person placed (or the bank's return) stays until released, and while an agent has
 * one of those nothing else is built for them.
 */

type Tx = Prisma.TransactionClient;
const ZERO = new Prisma.Decimal(0);

export interface BuildResult {
  batchId: string | null;
  batchReference: string | null;
  paymentsCreated: number;
  paymentsUpdated: number;
  newlyHeld: number;
  belowMinimum: number;
}

export async function lockBatch(tx: Tx, id: string): Promise<CommissionBatch> {
  await tx.$queryRaw`SELECT id FROM commission_batches WHERE id = ${id}::uuid FOR UPDATE`;
  const batch = await tx.commissionBatch.findUnique({ where: { id } });
  if (!batch) throw new NotFoundError("Commission batch");
  return batch;
}

export async function getOrCreateDraft(tx: Tx, input: { asOf: Date; minimum: Prisma.Decimal; actorId: string | null }): Promise<CommissionBatch> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"commission_batch_draft"}))`;
  const existing = await tx.commissionBatch.findFirst({ where: { status: "draft" } });
  const now = new Date();
  if (existing) return tx.commissionBatch.update({ where: { id: existing.id }, data: { asOfDate: input.asOf, minimumPayment: input.minimum, updatedAt: now } });
  const stamp = input.asOf.toISOString().slice(0, 10).replace(/-/g, "");
  const sameDay = await tx.commissionBatch.count({ where: { reference: { startsWith: `CB-${stamp}-` } } });
  return tx.commissionBatch.create({
    data: { id: randomUUID(), reference: `CB-${stamp}-${String(sameDay + 1).padStart(2, "0")}`, status: "draft", asOfDate: input.asOf, minimumPayment: input.minimum, builtBy: input.actorId, createdAt: now, updatedAt: now },
  });
}

/**
 * Takes a batch's payments that were waiting for its decision out of play: they become `cancelled`, their commissions let go of them and are
 * accrued again, so the next build pays them afresh. Held payments stay where they are. Nothing was posted: commission is made payable only
 * when a batch is approved.
 */
export async function cancelWaitingPaymentsInTx(tx: Tx, batchId: string, actorId: string, why: string): Promise<number> {
  const payments = await tx.commissionPayment.findMany({ where: { batchId, status: "pending_approval" }, select: { id: true }, orderBy: { id: "asc" } });
  const actor = adminEventActor(actorId);
  for (const { id } of payments) {
    await setCommissionStatuses(tx, id, { from: ["pending_approval"], to: "accrued", event: "batch_withdrawn", actor, metadata: { why } });
    await tx.commission.updateMany({ where: { paymentId: id }, data: { paymentId: null } });
    await tx.commissionPayment.update({ where: { id }, data: { status: "cancelled", offsetAmount: ZERO, grossAmount: ZERO, netAmount: ZERO, commissionAmount: ZERO, updatedAt: new Date() } });
  }
  if (payments.length > 0) await auditLog(tx, { actor: actorId, action: "commission_payments_cancelled", entity: "commission_batch", entityId: batchId, details: { payments: payments.length, why } });
  return payments.length;
}

/** A batch whose request was rejected is settled lazily (the approvals framework has no hook for a rejection). Idempotent. */
export async function settleRejectedBatches(): Promise<void> {
  const rejected = await prisma.$queryRaw<{ id: string }[]>`
    SELECT b.id FROM commission_batches b
    WHERE b.status = 'pending_approval'
      AND EXISTS (SELECT 1 FROM approval_requests a WHERE a.id = b.approval_request_id AND a.status = 'rejected')`;
  for (const { id } of rejected) {
    await prisma.$transaction(async (tx) => {
      const batch = await lockBatch(tx, id);
      if (batch.status !== "pending_approval") return;
      await tx.commissionBatch.update({ where: { id }, data: { status: "rejected", decidedAt: new Date(), updatedAt: new Date() } });
      await cancelWaitingPaymentsInTx(tx, id, SYSTEM_ACTOR_ID, "The batch was rejected.");
      await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "commission_batch_rejected", entity: "commission_batch", entityId: id, details: { requestId: batch.approvalRequestId } });
    });
  }
}

// ---------------------------------------------------------------- building

interface AgentOutcome {
  kind: "created" | "updated" | "skipped_below_minimum" | "unchanged";
  newlyHeld: boolean;
  notificationIds: string[];
}

/** Moves a commission payment into the draft batch, merging it into the draft's own payment for the agent when there is one. Returns the payment that now carries it. */
async function moveIntoDraft(tx: Tx, payment: CommissionPayment, draft: CommissionBatch, existingHome: CommissionPayment | null): Promise<CommissionPayment> {
  if (payment.batchId === draft.id) return payment;
  if (!existingHome) return tx.commissionPayment.update({ where: { id: payment.id }, data: { batchId: draft.id, updatedAt: new Date() } });
  // Two payments for one agent cannot share a batch: the older one's commissions join the draft's payment and it is cancelled.
  await tx.commission.updateMany({ where: { paymentId: payment.id }, data: { paymentId: existingHome.id } });
  await tx.commissionPayment.update({ where: { id: payment.id }, data: { status: "cancelled", commissionAmount: ZERO, offsetAmount: ZERO, grossAmount: ZERO, netAmount: ZERO, heldReason: null, heldAgentReason: null, updatedAt: new Date() } });
  return existingHome;
}

async function processAgent(agentId: string, ctx: { today: Date; minimum: Prisma.Decimal; actorId: string | null }): Promise<AgentOutcome> {
  const unchanged: AgentOutcome = { kind: "unchanged", newlyHeld: false, notificationIds: [] };
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM agent_profiles WHERE id = ${agentId}::uuid FOR UPDATE`;
    const agent = await tx.agentProfile.findUniqueOrThrow({ where: { id: agentId }, select: { userId: true } });

    // A hold a person placed, or the bank's return, freezes this agent's payments until it is released.
    const manual = await tx.commissionPayment.findFirst({ where: { agentId, status: "held", heldReason: { in: ["admin_hold", "returned_by_bank"] } }, select: { id: true } });
    if (manual) return unchanged;

    const open = await tx.commissionPayment.findMany({ where: { agentId, status: { in: ["scheduled", "held"] } }, include: { batch: { select: { status: true } } }, orderBy: { createdAt: "asc" } });
    // A payment in a batch that is waiting for its decision stays exactly as the approver was shown it.
    if (open.some((p) => p.batch.status === "pending_approval")) return unchanged;

    const fresh = await tx.commission.findMany({ where: { agentId, status: "accrued", paymentId: null, payableFrom: { lte: ctx.today } }, select: { id: true, amount: true }, orderBy: { id: "asc" } });
    const attached = await tx.commission.findMany({ where: { paymentId: { in: open.map((p) => p.id) }, status: "accrued" }, select: { id: true, amount: true } });
    const total = [...fresh, ...attached].reduce((t, c) => t.plus(c.amount), ZERO);

    if (total.isZero()) {
      for (const p of open) if ((await liveCommissionTotal(tx, p.id)).count === 0) await tx.commissionPayment.update({ where: { id: p.id }, data: { status: "cancelled", updatedAt: new Date() } });
      return unchanged;
    }
    if (open.length === 0 && total.lt(ctx.minimum)) return { ...unchanged, kind: "skipped_below_minimum" };

    const draft = await getOrCreateDraft(tx, { asOf: ctx.today, minimum: ctx.minimum, actorId: ctx.actorId });
    const homeInDraft = open.find((p) => p.batchId === draft.id) ?? null;
    let target: CommissionPayment | null = homeInDraft;
    for (const p of open) {
      if (p.id === homeInDraft?.id) continue;
      if ((await recordedOffsets(tx, p.id)).gt(0) && target) continue; // a payment with recovered debts is never merged away
      target = await moveIntoDraft(tx, p, draft, target);
    }

    const verdict = await evaluatePaymentHold(tx, agentId);
    const recorded = target ? await recordedOffsets(tx, target.id) : ZERO;
    const available = await availableForOffset(tx, agentId, target?.id);
    const amounts = paymentAmounts(total, recorded, available, !verdict.reason);
    const now = new Date();
    const status = verdict.reason ? "held" : "scheduled";
    const fields = {
      ...amounts,
      status,
      heldReason: verdict.reason,
      heldAgentReason: null, // a hold the system places tells the agent no reason
      heldNote: null,
      heldBy: verdict.reason ? SYSTEM_ACTOR_ID : null,
      heldAt: verdict.reason ? now : null,
      approvedDestination: verdict.destination ? (verdict.destination as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
      updatedAt: now,
    } as const;

    let payment: CommissionPayment;
    let kind: "created" | "updated";
    if (target) {
      payment = await tx.commissionPayment.update({ where: { id: target.id }, data: { batchId: draft.id, ...fields } });
      kind = "updated";
    } else {
      payment = await tx.commissionPayment.create({ data: { id: randomUUID(), batchId: draft.id, agentId, createdAt: now, ...fields } });
      kind = "created";
    }
    if (fresh.length > 0) await tx.commission.updateMany({ where: { id: { in: fresh.map((c) => c.id) }, paymentId: null }, data: { paymentId: payment.id } });

    await auditLog(tx, {
      actor: ctx.actorId ?? SYSTEM_ACTOR_ID,
      action: verdict.reason ? "commission_payment_held" : "commission_payment_built",
      entity: "commission_payment",
      entityId: payment.id,
      details: { batchId: draft.id, agentId, commissions: fresh.length + attached.length, commissionTotal: total.toFixed(2), offset: amounts.offsetAmount.toFixed(2), net: amounts.netAmount.toFixed(2), heldReason: verdict.reason },
    });

    const becameHeld = Boolean(verdict.reason) && target?.status !== "held";
    const notificationIds: string[] = [];
    if (becameHeld && AGENT_NOTIFIED_HOLD_REASONS.includes(verdict.reason!)) {
      notificationIds.push(...(await notify(tx, { type: "agent.commission_held", userId: agent.userId, payload: { agentId } })).notificationIds);
    }
    return { kind, newlyHeld: becameHeld, notificationIds };
  });
}

export async function buildCommissionBatch(opts: { source: "scheduled" | "manual"; actorId?: string | null; today?: Date } = { source: "scheduled" }): Promise<BuildResult> {
  await settleRejectedBatches();
  const today = startOfUtcDay(opts.today ?? new Date());
  const settings = await getCommissionSettings();
  const ctx = { today, minimum: settings.minimumPayment, actorId: opts.actorId ?? null };

  const due = await prisma.commission.findMany({ where: { status: "accrued", paymentId: null, payableFrom: { lte: today } }, select: { agentId: true }, distinct: ["agentId"] });
  const held = await prisma.commissionPayment.findMany({ where: { status: "held", heldReason: { in: [...AUTO_CLEARING_HOLD_REASONS] } }, select: { agentId: true }, distinct: ["agentId"] });
  const scheduled = await prisma.commissionPayment.findMany({ where: { status: "scheduled", batch: { status: "draft" } }, select: { agentId: true }, distinct: ["agentId"] });
  const agentIds = [...new Set([...due, ...held, ...scheduled].map((r) => r.agentId))].sort();

  const result: BuildResult = { batchId: null, batchReference: null, paymentsCreated: 0, paymentsUpdated: 0, newlyHeld: 0, belowMinimum: 0 };
  const notificationIds: string[] = [];
  for (const agentId of agentIds) {
    const outcome = await processAgent(agentId, ctx);
    if (outcome.kind === "created") result.paymentsCreated += 1;
    else if (outcome.kind === "updated") result.paymentsUpdated += 1;
    else if (outcome.kind === "skipped_below_minimum") result.belowMinimum += 1;
    if (outcome.newlyHeld) result.newlyHeld += 1;
    notificationIds.push(...outcome.notificationIds);
  }
  const draft = await prisma.commissionBatch.findFirst({ where: { status: "draft" } });
  result.batchId = draft?.id ?? null;
  result.batchReference = draft?.reference ?? null;

  if (result.newlyHeld > 0) {
    notificationIds.push(...(await prisma.$transaction(async (tx) => (await notifyMany(tx, { type: "commissions.payments_held", userIds: await getPaymentsAdminRecipientUserIds(tx) })).notificationIds)));
  }
  await enqueueDispatch(notificationIds);
  return result;
}

// ---------------------------------------------------------------- raising

/** Re-looks at every payable payment of a draft just before it is raised, so the approver is shown today's account and today's amounts. */
async function refreshDraftPayments(tx: Tx, batchId: string): Promise<void> {
  const payments = await tx.commissionPayment.findMany({ where: { batchId, status: "scheduled" }, orderBy: { id: "asc" } });
  for (const p of payments) {
    await tx.$queryRaw`SELECT id FROM agent_profiles WHERE id = ${p.agentId}::uuid FOR UPDATE`;
    const { total, count } = await liveCommissionTotal(tx, p.id);
    const now = new Date();
    if (count === 0) {
      await tx.commissionPayment.update({ where: { id: p.id }, data: { status: "cancelled", commissionAmount: ZERO, offsetAmount: ZERO, grossAmount: ZERO, netAmount: ZERO, updatedAt: now } });
      continue;
    }
    const verdict = await evaluatePaymentHold(tx, p.agentId);
    const amounts = paymentAmounts(total, await recordedOffsets(tx, p.id), await availableForOffset(tx, p.agentId, p.id), !verdict.reason);
    await tx.commissionPayment.update({
      where: { id: p.id },
      data: {
        ...amounts,
        approvedDestination: verdict.destination ? (verdict.destination as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
        ...(verdict.reason ? { status: "held", heldReason: verdict.reason, heldAgentReason: null, heldAt: now, heldNote: null, heldBy: SYSTEM_ACTOR_ID } : {}),
        updatedAt: now,
      },
    });
  }
}

export async function raiseCommissionBatch(actor: { id: string; roles: string[] }, batchId: string, input: RaiseBatchInput, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  await settleRejectedBatches();
  const { dto, notificationIds, afterCommit } = await prisma.$transaction(async (tx) => {
    const batch = await lockBatch(tx, batchId);
    if (batch.status !== "draft") throw new ConflictError(`Only a draft batch can be raised for approval (this one is ${batch.status.replace("_", " ")}).`);
    await refreshDraftPayments(tx, batchId);

    const payable = await tx.commissionPayment.findMany({ where: { batchId, status: "scheduled" }, select: { id: true, netAmount: true, commissionAmount: true } });
    if (payable.length === 0) throw new AppError(409, "BATCH_HAS_NO_PAYABLE_PAYMENTS", "There is nothing in this batch that can be paid: every payment is held. Release or fix the held payments first.");
    const total = payable.reduce((t, p) => t.plus(p.netAmount), ZERO);

    // Moved to pending BEFORE raising, so the request's fingerprint sees the state it will be approved in, and linked to the request before it
    // exists: the super admin's direct path runs execute() inside this very call.
    const requestId = randomUUID();
    const now = new Date();
    await tx.commissionBatch.update({ where: { id: batchId }, data: { status: "pending_approval", approvalRequestId: requestId, raisedBy: actor.id, raisedAt: now, updatedAt: now } });
    await tx.commissionPayment.updateMany({ where: { batchId, status: "scheduled" }, data: { status: "pending_approval", updatedAt: now } });
    for (const p of payable) await setCommissionStatuses(tx, p.id, { from: ["accrued"], to: "pending_approval", event: "batched", actor: adminEventActor(actor.id), metadata: { batchId } });
    const raised = await raiseApprovalRequestInTx(
      tx,
      actor.id,
      actor.roles,
      {
        entityType: "commission",
        action: "send_batch",
        entityId: batchId,
        requestId,
        remarks: input.remarks,
        payload: { reference: batch.reference, payments: payable.length, total: total.toFixed(2), currency: PLATFORM_CURRENCY },
        requestedAmount: total.toFixed(2),
      },
      meta,
    );
    await auditLog(tx, { actor: actor.id, action: "commission_batch_raised", entity: "commission_batch", entityId: batchId, details: { requestId, reference: batch.reference, payments: payable.length, total: total.toFixed(2) }, ip: meta.ip ?? undefined });
    return raised;
  });
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  return { batchId, approvalRequest: { id: dto.id, status: dto.status, directBySuperAdmin: dto.directBySuperAdmin } };
}

// ---------------------------------------------------------------- the approval action

/** Everything the approver was shown, status aside: a hold the approver places must not make the request stale. A payment whose commissions or amounts changed does. */
async function computeBatchFingerprint(tx: Tx, batchId: string): Promise<string> {
  const batch = await tx.commissionBatch.findUnique({ where: { id: batchId } });
  if (!batch) return "missing";
  const payments = await tx.commissionPayment.findMany({ where: { batchId }, orderBy: { id: "asc" }, include: { commissions: { select: { id: true, amount: true, status: true }, orderBy: { id: "asc" } } } });
  const canonical = JSON.stringify({
    asOf: batch.asOfDate.toISOString().slice(0, 10),
    minimum: batch.minimumPayment.toFixed(2),
    payments: payments.map((p) => ({
      id: p.id,
      agentId: p.agentId,
      commission: p.commissionAmount.toFixed(2),
      offset: p.offsetAmount.toFixed(2),
      gross: p.grossAmount.toFixed(2),
      tax: p.taxWithheld.toFixed(2),
      net: p.netAmount.toFixed(2),
      destination: (p.approvedDestination as DestinationFingerprint | null)?.hash ?? null,
      commissions: p.commissions.map((c) => [c.id, c.amount.toFixed(2), c.status === "clawed_back"]),
    })),
  });
  return `${batch.status}:${createHash("sha256").update(canonical).digest("hex")}`;
}

async function executeBatch(tx: Tx, ctx: ApprovalExecutionContext) {
  const batch = await lockBatch(tx, ctx.entityId);
  if (batch.status !== "pending_approval" || batch.approvalRequestId !== ctx.requestId) throw new ConflictError("This batch is no longer waiting for approval, so it cannot be approved.");
  const decider = await approvalDeciderActor(tx, ctx.requestId);
  const payments = await tx.commissionPayment.findMany({ where: { batchId: batch.id, status: "pending_approval" }, orderBy: { id: "asc" }, include: { agent: { select: { id: true, userId: true, agentCode: true } } } });

  const notificationIds: string[] = [];
  let approved = 0;
  let held = 0;
  const now = new Date();
  for (const p of payments) {
    await tx.$queryRaw`SELECT id FROM agent_profiles WHERE id = ${p.agentId}::uuid FOR UPDATE`;
    const live = await liveCommissionTotal(tx, p.id);
    if (!live.total.equals(p.commissionAmount)) throw new ConflictError(`Agent ${p.agent.agentCode}'s commissions no longer match their payment, so this batch cannot be approved. Withdraw it and rebuild.`);

    const verdict = await evaluatePaymentHold(tx, p.agentId);
    const seen = p.approvedDestination as DestinationFingerprint | null;
    const changed = verdict.account && seen && (!destinationMatches(seen.hash, verdict.account, COMMISSION_DESTINATION_PURPOSE) || verdict.destination!.detailsChangedAt !== seen.detailsChangedAt);
    const reason: CommissionHoldReason | null = verdict.reason ?? (changed ? "bank_details_changed" : null);

    if (reason) {
      await tx.commissionPayment.update({ where: { id: p.id }, data: { status: "held", heldReason: reason, heldAgentReason: null, heldNote: null, heldBy: SYSTEM_ACTOR_ID, heldAt: now, offsetAmount: ZERO, grossAmount: p.commissionAmount, netAmount: p.commissionAmount, updatedAt: now } });
      await setCommissionStatuses(tx, p.id, { from: ["pending_approval"], to: "accrued", event: "batch_withdrawn", actor: decider, metadata: { why: "held at approval", reason } });
      await auditLog(tx, { actor: decider.id ?? p.agentId, action: "commission_payment_held", entity: "commission_payment", entityId: p.id, details: { batchId: batch.id, heldReason: reason, at: "approval" } });
      if (AGENT_NOTIFIED_HOLD_REASONS.includes(reason)) notificationIds.push(...(await notify(tx, { type: "agent.commission_held", userId: p.agent.userId, payload: { agentId: p.agentId } })).notificationIds);
      held += 1;
      continue;
    }

    // What was shown is what is paid: the offset the approver saw must still be there to take.
    const recorded = await recordedOffsets(tx, p.id);
    const available = await availableForOffset(tx, p.agentId, p.id);
    if (p.offsetAmount.minus(recorded).gt(available)) throw new ConflictError(`What agent ${p.agent.agentCode} owes back changed since this batch was raised, so it cannot be approved. Withdraw it and rebuild.`);

    await setCommissionStatuses(tx, p.id, { from: ["pending_approval"], to: "approved", event: "approved", actor: decider, metadata: { batchId: batch.id, requestId: ctx.requestId } });
    if (p.netAmount.isZero()) {
      // Everything due is taken off what the agent owes: nothing to send. It is settled here.
      await tx.commissionPayment.update({ where: { id: p.id }, data: { status: "approved", updatedAt: now } });
      const settled = await settlePaymentInTx(tx, p.id, { actor: decider, byOffsetOnly: true, ledgerActors: await approvalLedgerActors(tx, ctx.requestId) });
      notificationIds.push(...settled.notificationIds);
      approved += 1;
      continue;
    }
    const outbound = await createOutboundPaymentInTx(tx, {
      amount: p.netAmount,
      currency: PLATFORM_CURRENCY,
      settlesType: "commission",
      settlesId: p.id,
      internalRef: batch.reference,
      destination: null, // decided, and the account re-checked, at the moment of sending (commissions/settlement.ts)
    });
    await tx.commissionPayment.update({ where: { id: p.id }, data: { status: "approved", paymentTransactionId: outbound.id, updatedAt: now } });
    await auditLog(tx, { actor: decider.id ?? p.agentId, action: "commission_payment_approved", entity: "commission_payment", entityId: p.id, details: { batchId: batch.id, requestId: ctx.requestId, net: p.netAmount.toFixed(2), offset: p.offsetAmount.toFixed(2), paymentTransactionId: outbound.id } });
    approved += 1;
  }

  await tx.commissionBatch.update({ where: { id: batch.id }, data: { status: "approved", decidedAt: now, updatedAt: now } });
  await auditLog(tx, { actor: decider.id ?? batch.raisedBy ?? batch.id, action: "commission_batch_approved", entity: "commission_batch", entityId: batch.id, details: { requestId: ctx.requestId, approved, held } });
  return { notificationIds };
}

async function resolveBatchSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const batches = await db.commissionBatch.findMany({ where: { id: { in: entries.map((e) => e.entityId) } } });
  const sums = await db.commissionPayment.groupBy({ by: ["batchId"], where: { batchId: { in: batches.map((b) => b.id) }, status: { notIn: ["held", "cancelled"] } }, _sum: { netAmount: true } });
  const totalOf = new Map(sums.map((s) => [s.batchId, s._sum.netAmount ?? ZERO]));
  const byId = new Map(batches.map((b) => [b.id, b]));
  const out = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const b = byId.get(entry.entityId);
    if (!b) continue;
    out.set(entry.key, { ...NULL_APPROVAL_SUBJECT, internalRef: b.reference, amount: (totalOf.get(b.id) ?? ZERO).toFixed(2), currency: PLATFORM_CURRENCY });
  }
  return out;
}

async function describeBatch(entityId: string) {
  const batch = await prisma.commissionBatch.findUnique({ where: { id: entityId } });
  if (!batch) return null;
  const grouped = await prisma.commissionPayment.groupBy({ by: ["status"], where: { batchId: batch.id }, _count: { _all: true }, _sum: { netAmount: true, commissionAmount: true, offsetAmount: true } });
  const count = (s: string) => grouped.find((g) => g.status === s)?._count._all ?? 0;
  const live = grouped.filter((g) => g.status !== "held" && g.status !== "cancelled");
  return {
    batchReference: batch.reference,
    batchStatus: batch.status,
    asOfDate: batch.asOfDate.toISOString().slice(0, 10),
    payments: grouped.reduce((t, g) => t + g._count._all, 0),
    heldPayments: count("held"),
    commissionTotal: live.reduce((t, g) => t.plus(g._sum.commissionAmount ?? ZERO), ZERO).toFixed(2),
    offsetTotal: live.reduce((t, g) => t.plus(g._sum.offsetAmount ?? ZERO), ZERO).toFixed(2),
    payableTotal: live.reduce((t, g) => t.plus(g._sum.netAmount ?? ZERO), ZERO).toFixed(2),
    currency: PLATFORM_CURRENCY,
  };
}

registerApprovalAction({
  entityType: "commission",
  action: "send_batch",
  movesMoney: true,
  summary:
    "Approves a batch of agent commission payments: each agent's commission becomes payable and is queued as one bank transfer, sent in the background after the agent's bank details are checked once more. A payment whose bank details changed since the batch was raised is held, not sent.",
  raiserRoles: PAYMENTS_ADMIN_ROLES,
  approverRoles: COMMISSION_APPROVER_ROLES,
  computeFingerprint: computeBatchFingerprint,
  describe: (entityId) => describeBatch(entityId),
  resolveSubjects: resolveBatchSubjects,
  execute: executeBatch,
  // Withdrawing frees the commissions its payments carried; held payments stay held and are built again later.
  onWithdrawn: async (tx, ctx) => {
    const batch = await lockBatch(tx, ctx.entityId);
    if (batch.status !== "pending_approval" || batch.approvalRequestId !== ctx.requestId) return;
    await tx.commissionBatch.update({ where: { id: batch.id }, data: { status: "withdrawn", decidedAt: new Date(), updatedAt: new Date() } });
    await cancelWaitingPaymentsInTx(tx, batch.id, ctx.withdrawnBy, "The batch was withdrawn.");
    await auditLog(tx, { actor: ctx.withdrawnBy, action: "commission_batch_withdrawn", entity: "commission_batch", entityId: batch.id, details: { requestId: ctx.requestId } });
  },
});

