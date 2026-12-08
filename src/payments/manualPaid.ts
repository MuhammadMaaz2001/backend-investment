import { randomUUID } from "node:crypto";
import { Prisma } from "../generated/prisma/client";
import type { ApprovalEntityType, PaymentTransaction } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { AppError, BadRequestError, ConflictError, NotFoundError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { COMMISSION_APPROVER_ROLES, MATURITY_APPROVER_ROLES, PAYMENTS_ADMIN_ROLES, PAYOUT_APPROVER_ROLES, PLATFORM_CURRENCY, REFUND_APPROVER_ROLES } from "../config/constants";
import { approvalLedgerActors } from "../ledger/approvalActors";
import {
  NULL_APPROVAL_SUBJECT,
  registerApprovalAction,
  type ApprovalDb,
  type ApprovalExecutionContext,
  type ApprovalExecutionResult,
  type ApprovalSubject,
  type ApprovalSubjectEntry,
} from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { enqueueDispatch } from "../notifications/service";
import { settlementFor } from "./outbound";
import { assertPaidOnAllowed, settleManualPaidInTx, settleManualReturnInTx } from "./manualSettle";

/**
 * Payments paid (or sent back) by hand, recorded by one admin and confirmed by another. See payments/manualSettle.ts for what confirming does.
 *
 * ONE APPROVAL REQUEST = ONE RECORD (manual_payment_records). The request's entity is the record, so a payout or commission request can cover
 * several payments at once (a bulk record: each item keeps its own date, sending account, reference and fee); a refund or a withdrawal is one item
 * per record (the database holds that). Eight actions, one per kind and type, on the entity types that already exist:
 *     refund | payout | withdrawal | commission   x   record_manual_paid | record_manual_return
 * with each kind's own approver roles (all admin or super admin, never the maker) and PAYMENTS_ADMIN_ROLES to raise. The super admin raises and
 * confirms alone, with the step-up code and the alert (every action here moves money).
 *
 * NO DOUBLE PAYMENT: a payment is recordable only on the manual channel (payments/channelSwitch.ts), and a payment has at most ONE live item
 * (a partial unique index); the database also refuses to change the channel of a payment with a live item and refuses to let the sender claim a
 * manual one. A record that ends (rejected, withdrawn) frees its payments in the same transaction (onRejected / onWithdrawn), and the raise
 * settles any that did not as a backstop.
 */

export const MANUAL_KINDS = ["refund", "payout", "withdrawal", "commission"] as const;
export type ManualKind = (typeof MANUAL_KINDS)[number];
export const BULK_KINDS: readonly ManualKind[] = ["payout", "commission"];
export const MANUAL_BULK_MAX_ITEMS = 200;

export const PAID_ACTION = "record_manual_paid";
export const RETURN_ACTION = "record_manual_return";

const APPROVERS: Record<ManualKind, string[]> = {
  refund: REFUND_APPROVER_ROLES,
  payout: PAYOUT_APPROVER_ROLES,
  withdrawal: MATURITY_APPROVER_ROLES,
  commission: COMMISSION_APPROVER_ROLES,
};

type Tx = Prisma.TransactionClient;
type Meta = { ip?: string | null; userAgent?: string | null };

const asKind = (value: string | null): ManualKind | null => ((MANUAL_KINDS as readonly string[]).includes(value ?? "") ? (value as ManualKind) : null);
const dayOf = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);
const usd = (d: Prisma.Decimal) => `${PLATFORM_CURRENCY} ${d.toFixed(2)}`;

export interface ManualPaidItemInput {
  paymentId: string;
  paidOn: string;
  sendingAccount: string;
  bankReference?: string | null;
  fee?: string | null;
  note?: string | null;
}

export interface ManualReturnInputBody {
  returnedOn: string;
  bankReference?: string | null;
  note?: string | null;
}

// ---------------------------------------------------------------- freeing payments of a record that ended

/** Ends a record that did not complete (rejected or withdrawn) and frees its payments, in the caller's transaction. */
async function endRecordInTx(tx: Tx, recordId: string, status: "rejected" | "withdrawn"): Promise<void> {
  await tx.manualPaymentRecordItem.updateMany({ where: { recordId, active: true }, data: { active: false } });
  await tx.manualPaymentRecord.updateMany({ where: { id: recordId, status: "pending" }, data: { status, decidedAt: new Date() } });
}

/**
 * Backstop for a record whose request ended without the hook having run (rows from before a hook existed, or a rejection settled lazily):
 * any live item whose request is no longer pending is ended now. Called under the payments' row locks, before the live-item check.
 */
async function settleStaleRecordsInTx(tx: Tx, paymentIds: string[]): Promise<void> {
  const live = await tx.manualPaymentRecordItem.findMany({ where: { paymentTransactionId: { in: paymentIds }, active: true }, select: { recordId: true } });
  for (const recordId of new Set(live.map((i) => i.recordId))) {
    const record = await tx.manualPaymentRecord.findUnique({ where: { id: recordId } });
    if (!record || record.status !== "pending") continue;
    const request = await tx.approvalRequest.findUnique({ where: { id: record.approvalRequestId }, select: { status: true } });
    if (!request || request.status === "pending") continue;
    if (request.status === "approved") continue; // confirmed by execute(); its own transaction ends it
    await endRecordInTx(tx, recordId, request.status === "withdrawn" ? "withdrawn" : "rejected");
  }
}

// ---------------------------------------------------------------- raising

interface LoadedPayment {
  payment: PaymentTransaction;
  kind: ManualKind;
}

async function lockAndLoadPayments(tx: Tx, paymentIds: string[]): Promise<LoadedPayment[]> {
  const ordered = [...paymentIds].sort();
  for (const id of ordered) await tx.$queryRaw`SELECT id FROM payment_transactions WHERE id = ${id}::uuid FOR UPDATE`;
  const rows = await tx.paymentTransaction.findMany({ where: { id: { in: ordered }, direction: "outbound" } });
  if (rows.length !== ordered.length) throw new NotFoundError("Payment");
  return ordered.map((id) => {
    const payment = rows.find((r) => r.id === id)!;
    const kind = asKind(payment.settlesType);
    if (!kind) throw new BadRequestError("This payment is not a refund, payout, withdrawal or commission payment.");
    return { payment, kind };
  });
}

function summaryOf(loaded: LoadedPayment[]): { total: Prisma.Decimal; text: string } {
  const total = loaded.reduce((t, l) => t.plus(l.payment.amount), new Prisma.Decimal(0));
  const kind = loaded[0].kind;
  const noun = kind === "payout" ? "payout" : kind === "commission" ? "commission payment" : kind;
  return { total, text: `${loaded.length} ${noun}${loaded.length === 1 ? "" : "s"} (${usd(total)})` };
}

/** Raise a record of payments paid by hand. One kind per record; refunds and withdrawals one payment each. */
export async function raiseManualPaid(admin: { id: string; roles: string[] }, items: ManualPaidItemInput[], meta: Meta = {}) {
  if (items.length === 0) throw new BadRequestError("Choose at least one payment.");
  if (items.length > MANUAL_BULK_MAX_ITEMS) throw new BadRequestError(`A record covers at most ${MANUAL_BULK_MAX_ITEMS} payments.`);
  if (new Set(items.map((i) => i.paymentId)).size !== items.length) throw new BadRequestError("The same payment is listed twice.");

  const { dto, notificationIds, afterCommit, recordId } = await prisma.$transaction(
    async (tx) => {
      const loaded = await lockAndLoadPayments(tx, items.map((i) => i.paymentId));
      const kind = loaded[0].kind;
      if (loaded.some((l) => l.kind !== kind)) throw new BadRequestError("A record covers one kind of payment: payouts with payouts, commission payments with commission payments.");
      if (loaded.length > 1 && !BULK_KINDS.includes(kind)) throw new BadRequestError("A refund or a withdrawal is recorded on its own.");

      await settleStaleRecordsInTx(tx, loaded.map((l) => l.payment.id));
      for (const { payment } of loaded) {
        if (payment.channel !== "manual") throw new AppError(409, "PAYMENT_NOT_MANUAL", "This payment is set to be sent through the bank network. Choose to pay it manually first.");
        if (payment.airwallexRef || !["pending", "failed"].includes(payment.status) || payment.manualRequestId) {
          throw new ConflictError("This payment has already been sent or settled, so it cannot be recorded as paid by hand.");
        }
      }
      const live = await tx.manualPaymentRecordItem.count({ where: { paymentTransactionId: { in: loaded.map((l) => l.payment.id) }, active: true } });
      if (live > 0) throw new AppError(409, "MANUAL_RECORD_PENDING", "A manual record for one of these payments is already waiting for a decision.");

      const rows: Prisma.ManualPaymentRecordItemCreateManyInput[] = [];
      const recordIdNew = randomUUID();
      const now = new Date();
      for (const input of items) {
        const { payment } = loaded.find((l) => l.payment.id === input.paymentId)!;
        const settlement = settlementFor(payment);
        const verdict = settlement.checkManual ? await settlement.checkManual(tx, payment) : ({ ok: true } as const);
        if (!verdict.ok) throw new ConflictError(`${verdict.reason}`);
        const paidOn = dayOf(input.paidOn);
        assertPaidOnAllowed(paidOn, payment.createdAt);
        const fee = new Prisma.Decimal(input.fee ?? "0");
        if (fee.lt(0) || fee.gt(payment.amount)) throw new BadRequestError("The bank fee must be zero or more, and not more than the payment.");
        rows.push({
          id: randomUUID(),
          recordId: recordIdNew,
          kind,
          itemId: payment.settlesId!,
          paymentTransactionId: payment.id,
          paidOn,
          sendingAccount: input.sendingAccount.trim(),
          bankReference: input.bankReference?.trim() || null,
          fee,
          note: input.note?.trim() || null,
          active: true,
          createdAt: now,
        });
      }

      const requestId = randomUUID();
      // The record first (its request is pre-assigned and the foreign key is deferred): the super admin's request executes inside the raise below
      // and reads these rows.
      await tx.manualPaymentRecord.create({ data: { id: recordIdNew, kind, type: "paid", status: "pending", approvalRequestId: requestId, createdBy: admin.id, createdAt: now } });
      await tx.manualPaymentRecordItem.createMany({ data: rows });

      const summary = summaryOf(loaded);
      await auditLog(tx, {
        actor: admin.id,
        action: "manual_payment_record_raised",
        entity: "manual_payment_record",
        entityId: recordIdNew,
        details: { kind, type: "paid", payments: loaded.length, approvalRequestId: requestId },
        ip: meta.ip ?? undefined,
      });
      const raised = await raiseApprovalRequestInTx(
        tx,
        admin.id,
        admin.roles,
        {
          entityType: kind as ApprovalEntityType,
          action: PAID_ACTION,
          entityId: recordIdNew,
          requestId,
          requestedAmount: summary.total.toFixed(2),
          remarks: `Record ${summary.text} as paid outside the system.`,
        },
        meta,
      );
      return { ...raised, recordId: recordIdNew };
    },
    { timeout: 60_000, maxWait: 10_000 },
  );
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  return { approvalRequest: dto, recordId };
}

/** Raise a record that the bank sent a manually paid payment back. One payment per record. */
export async function raiseManualReturn(admin: { id: string; roles: string[] }, paymentId: string, body: ManualReturnInputBody, meta: Meta = {}) {
  const { dto, notificationIds, afterCommit, recordId } = await prisma.$transaction(async (tx) => {
    const [loaded] = await lockAndLoadPayments(tx, [paymentId]);
    const { payment, kind } = loaded;
    if (payment.channel !== "manual" || payment.status !== "completed" || !payment.manualRequestId || !payment.paidOn || !payment.sendingAccount) {
      throw new ConflictError("Only a payment that was recorded as paid by hand can be recorded as sent back by the bank.");
    }
    await settleStaleRecordsInTx(tx, [payment.id]);
    if ((await tx.manualPaymentRecordItem.count({ where: { paymentTransactionId: payment.id, active: true } })) > 0) {
      throw new AppError(409, "MANUAL_RECORD_PENDING", "A manual record for this payment is already waiting for a decision.");
    }
    const returnedOn = dayOf(body.returnedOn);
    if (returnedOn.getTime() > new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z").getTime()) throw new ConflictError("The date the money came back cannot be in the future.");
    if (returnedOn.getTime() < payment.paidOn.getTime()) throw new ConflictError("The date the money came back cannot be before the date it was paid.");

    const now = new Date();
    const recordIdNew = randomUUID();
    const requestId = randomUUID();
    await tx.manualPaymentRecord.create({ data: { id: recordIdNew, kind, type: "return", status: "pending", approvalRequestId: requestId, createdBy: admin.id, createdAt: now } });
    await tx.manualPaymentRecordItem.create({
      data: {
        id: randomUUID(),
        recordId: recordIdNew,
        kind,
        itemId: payment.settlesId!,
        paymentTransactionId: payment.id,
        paidOn: returnedOn,
        // The account the money came back to is the one it was sent from.
        sendingAccount: payment.sendingAccount,
        bankReference: body.bankReference?.trim() || null,
        fee: new Prisma.Decimal(0),
        note: body.note?.trim() || null,
        active: true,
        createdAt: now,
      },
    });
    await auditLog(tx, { actor: admin.id, action: "manual_payment_record_raised", entity: "manual_payment_record", entityId: recordIdNew, details: { kind, type: "return", payments: 1, approvalRequestId: requestId }, ip: meta.ip ?? undefined });
    const raised = await raiseApprovalRequestInTx(
      tx,
      admin.id,
      admin.roles,
      { entityType: kind as ApprovalEntityType, action: RETURN_ACTION, entityId: recordIdNew, requestId, requestedAmount: payment.amount.toFixed(2), remarks: `Record that the bank sent back a payment of ${usd(payment.amount)} that was paid outside the system.` },
      meta,
    );
    return { ...raised, recordId: recordIdNew };
  }, { timeout: 60_000, maxWait: 10_000 });
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);
  return { approvalRequest: dto, recordId };
}

// ---------------------------------------------------------------- confirming

async function confirmRecord(tx: Tx, ctx: ApprovalExecutionContext, type: "paid" | "return"): Promise<ApprovalExecutionResult> {
  await tx.$queryRaw`SELECT id FROM manual_payment_records WHERE id = ${ctx.entityId}::uuid FOR UPDATE`;
  const record = await tx.manualPaymentRecord.findUnique({ where: { id: ctx.entityId }, include: { items: { orderBy: { paymentTransactionId: "asc" } } } });
  if (!record || record.type !== type) throw new NotFoundError("Manual payment record");
  if (record.status !== "pending") throw new ConflictError("This record is no longer waiting for a decision.");
  const live = record.items.filter((i) => i.active);
  if (live.length === 0) throw new ConflictError("This record has nothing left to confirm.");

  const actors = await approvalLedgerActors(tx, ctx.requestId);
  const request = await tx.approvalRequest.findUnique({ where: { id: ctx.requestId }, select: { maker: true } });
  const recordedBy = record.createdBy;
  const confirmedBy = actors.checker ?? request?.maker ?? recordedBy;

  const notificationIds: string[] = [];
  const afterCommit: Array<() => Promise<void>> = [];
  for (const item of live) {
    const result =
      type === "paid"
        ? await settleManualPaidInTx(tx, {
            paymentId: item.paymentTransactionId,
            paidOn: item.paidOn,
            sendingAccount: item.sendingAccount,
            bankReference: item.bankReference,
            fee: item.fee,
            note: item.note,
            recordedBy,
            confirmedBy,
            requestId: ctx.requestId,
            ledgerActors: actors,
          })
        : await settleManualReturnInTx(tx, { paymentId: item.paymentTransactionId, returnedOn: item.paidOn, note: item.note, confirmedBy, recordedBy, requestId: ctx.requestId });
    notificationIds.push(...result.notificationIds);
    afterCommit.push(...result.afterCommit);
  }
  await tx.manualPaymentRecordItem.updateMany({ where: { recordId: record.id, active: true }, data: { active: false } });
  await tx.manualPaymentRecord.update({ where: { id: record.id }, data: { status: "confirmed", decidedAt: new Date() } });
  await auditLog(tx, {
    actor: confirmedBy,
    action: "manual_payment_record_confirmed",
    entity: "manual_payment_record",
    entityId: record.id,
    details: { kind: record.kind, type, payments: live.length, approvalRequestId: ctx.requestId, recordedBy },
  });
  return {
    notificationIds,
    afterCommit: async () => {
      for (const run of afterCommit) {
        try {
          await run();
        } catch (err) {
          console.error("[payments] a follow-up after a manual payment failed", err instanceof Error ? err.message : err);
        }
      }
    },
  };
}

// ---------------------------------------------------------------- reading a request

async function describeRecord(entityId: string) {
  const record = await prisma.manualPaymentRecord.findUnique({ where: { id: entityId }, include: { items: { include: { paymentTransaction: { select: { amount: true, currency: true, internalRef: true } } }, orderBy: { createdAt: "asc" } } } });
  if (!record) return null;
  const total = record.items.reduce((t, i) => t.plus(i.paymentTransaction.amount), new Prisma.Decimal(0));
  return {
    kind: record.kind,
    type: record.type,
    status: record.status,
    payments: record.items.length,
    total: total.toFixed(2),
    currency: PLATFORM_CURRENCY,
    items: record.items.map((i) => ({
      paymentId: i.paymentTransactionId,
      itemId: i.itemId,
      reference: i.paymentTransaction.internalRef,
      amount: i.paymentTransaction.amount.toFixed(2),
      [record.type === "return" ? "returnedOn" : "paidOn"]: i.paidOn.toISOString().slice(0, 10),
      sendingAccount: i.sendingAccount,
      bankReference: i.bankReference,
      fee: i.fee.toFixed(2),
      note: i.note,
    })),
  };
}

async function resolveRecordSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const records = await db.manualPaymentRecord.findMany({
    where: { id: { in: [...new Set(entries.map((e) => e.entityId))] } },
    include: { items: { include: { paymentTransaction: { select: { amount: true, internalRef: true } } } } },
  });
  const byId = new Map(records.map((r) => [r.id, r]));
  const payoutIds = records.filter((r) => r.kind === "payout").flatMap((r) => r.items.map((i) => i.itemId));
  const withdrawalIds = records.filter((r) => r.kind === "withdrawal").flatMap((r) => r.items.map((i) => i.itemId));
  const refundIds = records.filter((r) => r.kind === "refund").flatMap((r) => r.items.map((i) => i.itemId));
  const investorInclude = { investor: { select: { id: true, fullName: true, investorRfid: true, user: { select: { email: true } } } }, package: { select: { name: true } } } as const;
  const [payouts, withdrawals, refunds] = await Promise.all([
    payoutIds.length ? db.payout.findMany({ where: { id: { in: payoutIds } }, select: { id: true, investment: { select: { id: true, internalRef: true, ...investorInclude } } } }) : Promise.resolve([]),
    withdrawalIds.length ? db.withdrawal.findMany({ where: { id: { in: withdrawalIds } }, select: { id: true, investment: { select: { id: true, internalRef: true, ...investorInclude } } } }) : Promise.resolve([]),
    refundIds.length ? db.refund.findMany({ where: { id: { in: refundIds } }, select: { id: true, investment: { select: { id: true, internalRef: true, ...investorInclude } } } }) : Promise.resolve([]),
  ]);
  const investmentOf = new Map<string, (typeof payouts)[number]["investment"]>();
  for (const row of [...payouts, ...withdrawals, ...refunds]) if (row.investment) investmentOf.set(row.id, row.investment);

  const out = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const record = byId.get(entry.entityId);
    if (!record) continue;
    const total = record.items.reduce((t, i) => t.plus(i.paymentTransaction.amount), new Prisma.Decimal(0));
    const single = record.items.length === 1 ? record.items[0] : null;
    const investment = single ? investmentOf.get(single.itemId) : undefined;
    out.set(entry.key, {
      ...NULL_APPROVAL_SUBJECT,
      investorId: investment?.investor.id ?? null,
      investorName: investment?.investor.fullName ?? null,
      investorEmail: investment?.investor.user.email ?? null,
      investorRfid: investment?.investor.investorRfid ?? null,
      investmentId: investment?.id ?? null,
      internalRef: investment?.internalRef ?? single?.paymentTransaction.internalRef ?? null,
      packageName: investment?.package.name ?? null,
      amount: total.toFixed(2),
      currency: PLATFORM_CURRENCY,
    });
  }
  return out;
}

async function recordFingerprint(tx: Tx, entityId: string): Promise<string> {
  const record = await tx.manualPaymentRecord.findUnique({ where: { id: entityId }, select: { status: true } });
  if (!record) return "missing";
  const live = await tx.manualPaymentRecordItem.count({ where: { recordId: entityId, active: true } });
  return `${record.status}:${live}`;
}

for (const kind of MANUAL_KINDS) {
  for (const type of ["paid", "return"] as const) {
    registerApprovalAction({
      entityType: kind as ApprovalEntityType,
      action: type === "paid" ? PAID_ACTION : RETURN_ACTION,
      movesMoney: true,
      summary:
        type === "paid"
          ? "Records that staff paid one or more approved payments outside the system: books them exactly as if the bank network had delivered them, with the date, account and reference entered."
          : "Records that the bank sent a payment that was paid outside the system back: reverses what its payment booked and returns the item so it can be paid again.",
      raiserRoles: PAYMENTS_ADMIN_ROLES,
      approverRoles: APPROVERS[kind],
      computeFingerprint: recordFingerprint,
      describe: (entityId) => describeRecord(entityId),
      resolveSubjects: resolveRecordSubjects,
      execute: (tx, ctx) => confirmRecord(tx, ctx, type),
      // A record that did not go ahead frees its payments at once, so another can be raised for them.
      onWithdrawn: async (tx, ctx) => {
        await endRecordInTx(tx, ctx.entityId, "withdrawn");
      },
      onRejected: async (tx, ctx) => {
        await endRecordInTx(tx, ctx.entityId, "rejected");
      },
    });
  }
}
