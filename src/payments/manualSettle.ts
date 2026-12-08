import { Prisma } from "../generated/prisma/client";
import type { PaymentTransaction } from "../generated/prisma/client";
import { ConflictError, NotFoundError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { PLATFORM_CURRENCY } from "../config/constants";
import type { LedgerActors } from "../ledger/approvalActors";
import type { AirwallexTransfer } from "../lib/airwallex";
import { settlementFor, type SettlementContext } from "./outbound";

/**
 * Recording that staff paid an outbound payment by hand, and that the bank sent one back. Both run inside the transaction of the approval that
 * confirms them (payments/manualPaid.ts), under the payment row's lock, and reuse the SAME settlement hooks Airwallex uses, so the ledger
 * postings, the business item's status, the documents and the notices are the Airwallex ones by construction:
 *
 *   paid     the payment row goes straight to `completed` with what staff entered (date, sending account, reference, note, fee), then the kind's
 *            onAccepted (status `sent`, and the bank fee the company bore, if any) and onCompleted (status `paid`, the principal booking, the
 *            investor's or agent's notice) run, in that order, with a context saying it was paid by hand: the staff date is the paid date, the
 *            people behind the request are maker and checker of what is booked, and no separate "sent" notice goes out;
 *   returned the payment goes `completed` -> `failed`, and the kind's onReturnedAfterCompletion mirrors what the settlement booked and puts the
 *            item back so it can be paid again (as a NEW payment, as for an Airwallex return).
 *
 * Nothing here is ever reached for an Airwallex payment: the row must be on the manual channel, which the database guards.
 */

type Tx = Prisma.TransactionClient;

const PAYABLE_STATUSES = ["pending", "failed"] as const;

const todayUtcDate = () => new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");

export interface ManualPaidInput {
  paymentId: string;
  paidOn: Date;
  sendingAccount: string;
  bankReference: string | null;
  fee: Prisma.Decimal;
  note: string | null;
  /** Who wrote the record (its maker) and who confirmed it (its checker); either may be the super admin acting alone. */
  recordedBy: string;
  confirmedBy: string;
  requestId: string;
  ledgerActors: LedgerActors;
}

export interface ManualSettleResult {
  notificationIds: string[];
  afterCommit: Array<() => Promise<void>>;
}

async function lockPayment(tx: Tx, paymentId: string): Promise<PaymentTransaction> {
  await tx.$queryRaw`SELECT id FROM payment_transactions WHERE id = ${paymentId}::uuid FOR UPDATE`;
  const payment = await tx.paymentTransaction.findFirst({ where: { id: paymentId, direction: "outbound" } });
  if (!payment) throw new NotFoundError("Payment");
  return payment;
}

/** The date staff entered must be a real day that is not in the future and not before the payment was approved. */
export function assertPaidOnAllowed(paidOn: Date, approvedAt: Date): void {
  if (paidOn.getTime() > todayUtcDate().getTime()) throw new ConflictError("The date it was paid cannot be in the future.");
  const approvedDay = new Date(approvedAt.toISOString().slice(0, 10) + "T00:00:00.000Z");
  if (paidOn.getTime() < approvedDay.getTime()) throw new ConflictError("The date it was paid cannot be before the payment was approved.");
}

export async function settleManualPaidInTx(tx: Tx, input: ManualPaidInput): Promise<ManualSettleResult> {
  const payment = await lockPayment(tx, input.paymentId);
  if (payment.channel !== "manual") throw new ConflictError("This payment is not set to be paid by hand.");
  if (payment.airwallexRef || !(PAYABLE_STATUSES as readonly string[]).includes(payment.status)) {
    throw new ConflictError("This payment has already been sent or settled, so it cannot be recorded as paid by hand.");
  }
  const settlement = settlementFor(payment);
  const verdict = settlement.checkManual ? await settlement.checkManual(tx, payment) : ({ ok: true } as const);
  if (!verdict.ok) throw new ConflictError(`Not recorded: ${verdict.reason}`);
  assertPaidOnAllowed(input.paidOn, payment.createdAt);

  const now = new Date();
  const done = await tx.paymentTransaction.updateMany({
    where: { id: payment.id, direction: "outbound", channel: "manual", airwallexRef: null, manualRequestId: null, status: { in: [...PAYABLE_STATUSES] } },
    data: {
      status: "completed",
      submittedAt: now,
      completedAt: now,
      failureReason: null,
      failedAt: null,
      sendClaimedAt: null,
      ...(input.fee.gt(0) ? { fees: input.fee } : {}),
      paidOn: input.paidOn,
      sendingAccount: input.sendingAccount,
      bankReference: input.bankReference,
      manualNote: input.note,
      manualRequestId: input.requestId,
      manualRecordedBy: input.recordedBy,
    },
  });
  if (done.count === 0) throw new ConflictError("This payment changed while it was being recorded, so nothing was recorded. Look at it again.");

  const fresh = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id } });
  await auditLog(tx, {
    actor: input.confirmedBy,
    action: "outbound_payment_paid_manually",
    entity: "payment_transaction",
    entityId: payment.id,
    details: { settlesType: payment.settlesType, settlesId: payment.settlesId, approvalRequestId: input.requestId, recordedBy: input.recordedBy, paidOn: input.paidOn.toISOString().slice(0, 10), fee: input.fee.toFixed(2) },
  });

  const transfer: AirwallexTransfer = {
    id: `manual:${payment.id}`,
    requestId: payment.requestId,
    status: "PAID",
    feeAmount: input.fee.gt(0) ? input.fee : null,
    feeCurrency: PLATFORM_CURRENCY,
    amount: payment.amount,
    currency: payment.currency,
  };
  const ctx: SettlementContext = { via: "manual", paidOn: input.paidOn, ledgerActors: input.ledgerActors };
  const accepted = await settlement.onAccepted(tx, fresh, transfer, ctx);
  const completed = await settlement.onCompleted(tx, fresh, ctx);

  const afterCommit: Array<() => Promise<void>> = [];
  if (settlement.afterCompleted) {
    const after = settlement.afterCompleted.bind(settlement);
    afterCommit.push(() => after(fresh));
  }
  return { notificationIds: [...accepted, ...completed], afterCommit };
}

export interface ManualReturnInput {
  paymentId: string;
  returnedOn: Date;
  note: string | null;
  confirmedBy: string;
  recordedBy: string;
  requestId: string;
}

/** The status the business item must be in for a bank return to be recorded against it: it was recorded as paid and has not been returned since. */
async function itemWasPaid(tx: Tx, payment: PaymentTransaction): Promise<boolean> {
  const id = payment.settlesId!;
  switch (payment.settlesType) {
    case "payout":
      return (await tx.payout.count({ where: { id, status: "paid" } })) > 0;
    case "withdrawal":
      return (await tx.withdrawal.count({ where: { id, status: "paid" } })) > 0;
    case "commission":
      return (await tx.commissionPayment.count({ where: { id, status: "paid" } })) > 0;
    case "refund":
      return (await tx.refund.count({ where: { id, status: { in: ["sent", "completed"] } } })) > 0;
    default:
      return false;
  }
}

export async function settleManualReturnInTx(tx: Tx, input: ManualReturnInput): Promise<ManualSettleResult> {
  const payment = await lockPayment(tx, input.paymentId);
  if (payment.channel !== "manual" || payment.status !== "completed" || !payment.manualRequestId) {
    throw new ConflictError("Only a payment that was recorded as paid by hand can be recorded as sent back by the bank.");
  }
  if (!(await itemWasPaid(tx, payment))) throw new ConflictError("This payment is no longer in a state where a return can be recorded: it may already have been sent back.");
  if (input.returnedOn.getTime() > todayUtcDate().getTime()) throw new ConflictError("The date the money came back cannot be in the future.");
  if (payment.paidOn && input.returnedOn.getTime() < payment.paidOn.getTime()) throw new ConflictError("The date the money came back cannot be before the date it was paid.");

  const reason = `The bank sent this payment back after it was recorded as paid by hand (money back on ${input.returnedOn.toISOString().slice(0, 10)}).`;
  const done = await tx.paymentTransaction.updateMany({
    where: { id: payment.id, direction: "outbound", channel: "manual", status: "completed" },
    data: { status: "failed", failureReason: reason, failedAt: new Date(), sendClaimedAt: null },
  });
  if (done.count === 0) throw new ConflictError("This payment changed while the return was being recorded, so nothing was recorded. Look at it again.");

  const fresh = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: payment.id } });
  await auditLog(tx, {
    actor: input.confirmedBy,
    action: "outbound_payment_returned_manually",
    entity: "payment_transaction",
    entityId: payment.id,
    details: { settlesType: payment.settlesType, settlesId: payment.settlesId, approvalRequestId: input.requestId, recordedBy: input.recordedBy, returnedOn: input.returnedOn.toISOString().slice(0, 10) },
  });
  const notificationIds = await settlementFor(fresh).onReturnedAfterCompletion(tx, fresh, reason);
  return { notificationIds, afterCommit: [] };
}
