import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import type { PaymentTransaction, SettlesType } from "../generated/prisma/client";
import { ConflictError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { enqueueDispatch } from "../notifications/service";
import { recordTransferEventMismatch } from "./reverseReconciliation";
import { effectiveOutboundRail } from "./channel";
import type { LedgerActors } from "../ledger/approvalActors";
import { OUTBOUND_MAX_SEND_ATTEMPTS, OUTBOUND_SEND_CLAIM_TTL_MS, SYSTEM_ACTOR_ID } from "../config/constants";
import {
  AirwallexError,
  createTransfer,
  findTransferByRequestId,
  getTransfer,
  type AirwallexTransfer,
  type TransferBeneficiary,
} from "../lib/airwallex";
import { BRAND } from "../config/brand";

/**
 * Outbound payments — money leaving the company through Airwallex. Built for refunds (Slice 3, 6.8a)
 * and shared by whatever else sends money out next (payouts, withdrawals, commissions): the
 * business module creates a `pending` outbound payment_transactions row and registers what to do
 * when it is accepted, settled, refused or returned (`registerOutboundSettlement`); everything
 * about actually sending it — once, safely, visibly — lives here. See CLAUDE.md's refunds entry.
 *
 * ## Life of an outbound payment (payment_transactions.status)
 *   pending    created (at approval). Not yet accepted by Airwallex: queued, being sent, or a send
 *              that could not be confirmed and will be retried.
 *   submitted  Airwallex accepted it. It has an Airwallex id and the fee it charged, and the
 *              business module has written its ledger postings — in the SAME transaction that
 *              recorded the acceptance, so "money left" and "the ledger says so" cannot diverge.
 *   completed  settled (webhook payout.transfer.paid).
 *   failed     needs a person: Airwallex refused it (bad bank details, not enough balance, ...), a
 *              send could not be confirmed after OUTBOUND_MAX_SEND_ATTEMPTS tries, or an accepted
 *              transfer later failed or was cancelled (its postings are then reversed). An admin
 *              retries it (`retryOutboundPayment`) or, in the business module, abandons it.
 *              A COMPLETED transfer can also end here: Airwallex says a paid transfer can still fail
 *              (a bank return, weeks later). That is `onReturnedAfterCompletion` — the business module
 *              puts everything back and the payment is dead; it is never retried, a new one is raised.
 *
 * ## Sending exactly once
 *   - The transfer is created with `request_id` = payment_transactions.request_id. Airwallex
 *     refuses a second create with the same request_id (`duplicate_request_id`, naming the
 *     original transfer) — the request is adopted, never re-sent. That holds even if two processes
 *     call at once and however many times a retry runs.
 *   - Every send first LOOKS THE TRANSFER UP by its request_id, and only creates when there is none.
 *   - A row-level claim (send_claimed_at, guarded UPDATE) means one process at a time makes the
 *     call; an abandoned claim expires (OUTBOUND_SEND_CLAIM_TTL_MS). Safe to take over because of
 *     the two points above.
 *   - The request_id changes only when an ACCEPTED transfer later failed (a new transfer is then
 *     genuinely needed). A refused request created nothing, so it is re-sent under the same id.
 *
 * ## What is never done
 *   - Nothing is sent inside a database transaction (an HTTP call cannot be rolled back).
 *   - A definite refusal is never auto-retried; an unconfirmed send is, up to the cap, then it is
 *     handed to a person. Nothing sits silently.
 */

/**
 * How a settlement hook is being called. Through Airwallex (the default, and what an absent context means) the date is today and the bookings are
 * the system's. For a payment staff paid by hand (payments/manualSettle.ts) the hooks run back to back in the one transaction that records it, with
 * the date staff entered, the people behind the request as maker and checker of what is booked, and no "sent" notice (the recipient hears once).
 */
export interface SettlementContext {
  via: "airwallex" | "manual";
  paidOn?: Date;
  ledgerActors?: LedgerActors;
}

export interface OutboundSettlement {
  /** Airwallex accepted the transfer. Write the postings and state changes that follow from money
   * having left; runs in the same transaction as the acceptance. Returns notification ids. */
  onAccepted(tx: Prisma.TransactionClient, payment: PaymentTransaction, transfer: AirwallexTransfer, ctx?: SettlementContext): Promise<string[]>;
  /** It settled. */
  onCompleted(tx: Prisma.TransactionClient, payment: PaymentTransaction, ctx?: SettlementContext): Promise<string[]>;
  /** Runs once, after the transaction that recorded the completion has COMMITTED (never inside it, never on a rollback).
   * For work that must not hold the transaction open or fail it, such as writing a document. A failure here is logged,
   * not fatal: the work needs its own backstop. */
  afterCompleted?(payment: PaymentTransaction): Promise<void>;
  /** The send failed and needs a person. Nothing had been posted. */
  onFailed(tx: Prisma.TransactionClient, payment: PaymentTransaction, reason: string): Promise<string[]>;
  /** An accepted transfer failed or was cancelled afterwards: undo what onAccepted wrote. */
  onReturned(tx: Prisma.TransactionClient, payment: PaymentTransaction, reason: string): Promise<string[]>;
  /** A transfer already settled (`completed`) was then returned or failed: undo what onAccepted wrote
   * and put the business record back so the money can be sent again, as a new payment. */
  onReturnedAfterCompletion(tx: Prisma.TransactionClient, payment: PaymentTransaction, reason: string): Promise<string[]>;
  /**
   * The check made just before a transfer is CREATED (after Airwallex has been asked whether one already exists
   * for this request id, so a transfer that was already made is adopted whatever has changed since). It decides
   * where the money goes, from the records as they are now: `send` with the destination to use, or `hold` with a
   * reason, in which case nothing is sent. Not run inside a transaction (it makes its own writes); a settlement
   * with no hook sends to the destination frozen on the payment row.
   */
  beforeSend?(payment: PaymentTransaction): Promise<{ action: "send"; destination: OutboundDestination } | { action: "hold"; reason: string; code?: string }>;
  /** The payment was never sent because beforeSend held it; it is now `cancelled`. Runs in the transaction that records that. */
  onHeldBeforeSend?(tx: Prisma.TransactionClient, payment: PaymentTransaction, reason: string, code?: string): Promise<string[]>;
  /**
   * Whether this payment may be recorded as paid by hand right now, from the records as they are (inside the recording's own transaction): the
   * same checks the sender makes before it sends (the item is still approved, the person still qualifies, the account is complete and is the
   * one the approver saw), without the Airwallex-only ones, and without writing anything.
   */
  checkManual?(tx: Prisma.TransactionClient, payment: PaymentTransaction): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** True while sending this kind of payment is switched off (nothing is claimed, nothing is sent; the rows wait). */
  sendingPaused?(): Promise<boolean>;
}

const settlements = new Map<SettlesType, OutboundSettlement>();

export function registerOutboundSettlement(settlesType: SettlesType, settlement: OutboundSettlement): void {
  settlements.set(settlesType, settlement);
}

export function settlementFor(payment: PaymentTransaction): OutboundSettlement {
  const settlement = payment.settlesType ? settlements.get(payment.settlesType) : undefined;
  if (!settlement) throw new Error(`No outbound settlement is registered for "${payment.settlesType ?? "none"}"`);
  return settlement;
}

/** What is stored in payment_transactions.destination for an outbound row. */
export interface OutboundDestination {
  beneficiary: TransferBeneficiary;
  /** What the recipient's bank statement shows. */
  reference: string;
  /** For a payment whose destination is decided at send (payouts): the hash of the account it was read from
   * (payments/destinationCheck.ts), compared again if the send is attempted a second time. */
  destinationHash?: string;
}

export function requestIdFor(paymentId: string, attempt: number): string {
  return `bx-${paymentId}-a${attempt}`;
}

export function attemptOf(requestId: string | null): number {
  const match = requestId?.match(/-a(\d+)$/);
  return match ? Number(match[1]) : 1;
}

export async function createOutboundPaymentInTx(
  tx: Prisma.TransactionClient,
  input: {
    amount: Prisma.Decimal;
    currency: string;
    settlesType: SettlesType;
    settlesId: string;
    internalRef: string | null;
    /** Null when the settlement decides the destination at send time (`beforeSend`). */
    destination: OutboundDestination | null;
    /** Normally left out: the default outbound rail decides (payments/channel.ts). */
    channel?: "airwallex" | "manual";
  },
): Promise<PaymentTransaction> {
  const id = randomUUID();
  const channel = input.channel ?? (await effectiveOutboundRail(tx));
  return tx.paymentTransaction.create({
    data: {
      id,
      direction: "outbound",
      method: "wire_swift",
      internalRef: input.internalRef ?? undefined,
      amount: input.amount,
      currency: input.currency,
      status: "pending",
      channel,
      settlesType: input.settlesType,
      settlesId: input.settlesId,
      requestId: requestIdFor(id, 1),
      ...(input.destination ? { destination: input.destination as unknown as Prisma.InputJsonValue } : {}),
      createdAt: new Date(),
    },
  });
}

export type SendOutcome =
  | "submitted" // Airwallex accepted it (now, or earlier and just recorded)
  | "held" // the check before sending held it: cancelled, nothing was sent
  | "failed" // marked failed, needs a person
  | "retry_later" // could not be confirmed; stays pending and will be retried
  | "not_claimed"; // another process is sending it, or it is not pending

// ---------- recording outcomes ----------

async function recordAccepted(paymentId: string, transfer: AirwallexTransfer): Promise<string[]> {
  const notificationIds = await prisma.$transaction(async (tx) => {
    const guarded = await tx.paymentTransaction.updateMany({
      where: { id: paymentId, direction: "outbound", status: { in: ["pending", "failed"] } },
      data: {
        status: "submitted",
        airwallexRef: transfer.id,
        fees: transfer.feeAmount ?? undefined,
        submittedAt: new Date(),
        failureReason: null,
        failedAt: null,
        sendClaimedAt: null,
      },
    });
    if (guarded.count === 0) return []; // already recorded by another caller — nothing more to do

    const payment = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: paymentId } });
    await auditLog(tx, {
      actor: SYSTEM_ACTOR_ID,
      action: "outbound_payment_submitted",
      entity: "payment_transaction",
      entityId: paymentId,
      details: { airwallexTransferId: transfer.id, feeAmount: transfer.feeAmount?.toFixed(2) ?? null, settlesType: payment.settlesType, settlesId: payment.settlesId },
    });
    return settlementFor(payment).onAccepted(tx, payment, transfer);
  });
  await enqueueDispatch(notificationIds);
  return notificationIds;
}

async function recordFailed(paymentId: string, reason: string, opts: { returned: boolean; rotateRequestId: boolean }): Promise<void> {
  const notificationIds = await prisma.$transaction(async (tx) => {
    const current = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: paymentId } });
    const guarded = await tx.paymentTransaction.updateMany({
      // A returned transfer had been accepted (submitted); any other failure never was (pending).
      where: { id: paymentId, direction: "outbound", status: opts.returned ? "submitted" : "pending" },
      data: {
        status: "failed",
        failureReason: reason,
        failedAt: new Date(),
        sendClaimedAt: null,
        ...(opts.rotateRequestId ? { requestId: requestIdFor(paymentId, attemptOf(current.requestId) + 1), airwallexRef: null, submittedAt: null } : {}),
      },
    });
    if (guarded.count === 0) return [];

    const payment = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: paymentId } });
    await auditLog(tx, {
      actor: SYSTEM_ACTOR_ID,
      action: opts.returned ? "outbound_payment_returned" : "outbound_payment_failed",
      entity: "payment_transaction",
      entityId: paymentId,
      details: { reason, settlesType: payment.settlesType, settlesId: payment.settlesId },
    });
    const settlement = settlementFor(payment);
    return opts.returned ? settlement.onReturned(tx, payment, reason) : settlement.onFailed(tx, payment, reason);
  });
  await enqueueDispatch(notificationIds);
}

async function recordCompleted(paymentId: string): Promise<void> {
  const done = await prisma.$transaction(async (tx) => {
    const guarded = await tx.paymentTransaction.updateMany({
      where: { id: paymentId, direction: "outbound", status: "submitted" },
      data: { status: "completed", completedAt: new Date() },
    });
    if (guarded.count === 0) return null;
    const payment = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: paymentId } });
    await auditLog(tx, {
      actor: SYSTEM_ACTOR_ID,
      action: "outbound_payment_completed",
      entity: "payment_transaction",
      entityId: paymentId,
      details: { settlesType: payment.settlesType, settlesId: payment.settlesId },
    });
    return { payment, notificationIds: await settlementFor(payment).onCompleted(tx, payment) };
  });
  if (!done) return;
  await enqueueDispatch(done.notificationIds);
  try {
    await settlementFor(done.payment).afterCompleted?.(done.payment);
  } catch (err) {
    console.error("[payments] the follow-up after a completed transfer failed", err instanceof Error ? err.message : err);
  }
}

/**
 * A settled transfer that Airwallex then reports failed or cancelled (typically a bank return). One
 * guarded transition (completed -> failed), so a redelivered event, or the same event arriving twice
 * at once, finds nothing to do the second time; everything the business module undoes, and the alert
 * to payments admins, is written in this same transaction.
 */
async function recordReturnedAfterCompletion(paymentId: string, reason: string): Promise<boolean> {
  const notificationIds = await prisma.$transaction(async (tx) => {
    const guarded = await tx.paymentTransaction.updateMany({
      where: { id: paymentId, direction: "outbound", status: "completed" },
      data: { status: "failed", failureReason: reason, failedAt: new Date(), sendClaimedAt: null },
    });
    if (guarded.count === 0) return null;

    const payment = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: paymentId } });
    await auditLog(tx, {
      actor: SYSTEM_ACTOR_ID,
      action: "outbound_payment_returned_after_completion",
      entity: "payment_transaction",
      entityId: paymentId,
      details: { reason, settlesType: payment.settlesType, settlesId: payment.settlesId },
    });
    return settlementFor(payment).onReturnedAfterCompletion(tx, payment, reason);
  });
  if (notificationIds === null) return false;
  await enqueueDispatch(notificationIds);
  return true;
}

/** The check before sending held this payment: it was never sent, so it is `cancelled` and the business record is told. */
async function recordHeldBeforeSend(paymentId: string, reason: string, code?: string): Promise<void> {
  const notificationIds = await prisma.$transaction(async (tx) => {
    const guarded = await tx.paymentTransaction.updateMany({
      where: { id: paymentId, direction: "outbound", status: "pending" },
      data: { status: "cancelled", failureReason: reason, failedAt: new Date(), sendClaimedAt: null },
    });
    if (guarded.count === 0) return [];
    const payment = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: paymentId } });
    await auditLog(tx, {
      actor: SYSTEM_ACTOR_ID,
      action: "outbound_payment_held_before_send",
      entity: "payment_transaction",
      entityId: paymentId,
      details: { reason, settlesType: payment.settlesType, settlesId: payment.settlesId },
    });
    const settlement = settlementFor(payment);
    return settlement.onHeldBeforeSend ? settlement.onHeldBeforeSend(tx, payment, reason, code) : [];
  });
  await enqueueDispatch(notificationIds);
}

// Airwallex's own words for a transfer that will never deliver.
export const DEAD_TRANSFER_STATUSES = new Set(["FAILED", "CANCELLED", "REJECTED", "APPROVAL_REJECTED"]);

/** A transfer Airwallex already had for this payment (found by request_id, or named by a
 * duplicate-request refusal): record it as this payment's transfer, unless it is already dead. */
async function adoptExistingTransfer(paymentId: string, transfer: AirwallexTransfer): Promise<SendOutcome> {
  if (DEAD_TRANSFER_STATUSES.has(transfer.status)) {
    // The id is burned (Airwallex refuses to reuse it), so the next attempt gets a fresh one.
    await recordFailed(paymentId, "Airwallex reports that an earlier attempt to send this transfer failed. It has not been sent; a retry will send it again.", {
      returned: false,
      rotateRequestId: true,
    });
    return "failed";
  }
  await recordAccepted(paymentId, transfer);
  if (transfer.status === "PAID") await recordCompleted(paymentId);
  return "submitted";
}

// ---------- sending ----------

/**
 * Makes one send attempt for an outbound payment. Safe to call repeatedly and concurrently — see
 * the module comment. Never throws for an Airwallex problem; the outcome is recorded on the row.
 */
export async function sendOutboundPayment(paymentId: string): Promise<SendOutcome> {
  // A kind of payment can be switched off (the payout kill switch): nothing is claimed or sent, the row waits.
  const kind = await prisma.paymentTransaction.findUnique({ where: { id: paymentId }, select: { settlesType: true, channel: true } });
  // A payment that is paid by hand is never sent by the system (the claim below also refuses it, and so does the database).
  if (kind?.channel === "manual") return "not_claimed";
  if (kind?.settlesType && (await settlements.get(kind.settlesType)?.sendingPaused?.())) return "not_claimed";

  const now = new Date();
  const claimed = await prisma.paymentTransaction.updateMany({
    where: {
      id: paymentId,
      direction: "outbound",
      channel: "airwallex",
      status: "pending",
      OR: [{ sendClaimedAt: null }, { sendClaimedAt: { lt: new Date(now.getTime() - OUTBOUND_SEND_CLAIM_TTL_MS) } }],
    },
    data: { sendClaimedAt: now, sendAttempts: { increment: 1 } },
  });
  if (claimed.count === 0) return "not_claimed";

  const payment = await prisma.paymentTransaction.findUniqueOrThrow({ where: { id: paymentId } });
  const requestId = payment.requestId!;
  const destination = payment.destination as unknown as OutboundDestination | null;

  const giveUpOrWait = async (reason: string): Promise<SendOutcome> => {
    if (payment.sendAttempts >= OUTBOUND_MAX_SEND_ATTEMPTS) {
      await recordFailed(
        paymentId,
        `${reason} It could not be confirmed after ${payment.sendAttempts} attempts. Check with Airwallex whether it was sent before retrying.`,
        { returned: false, rotateRequestId: false },
      );
      return "failed";
    }
    // Stays pending — visible as "retrying" with the reason — and the sweeper tries again.
    await prisma.paymentTransaction.update({ where: { id: paymentId }, data: { sendClaimedAt: null, failureReason: `${reason} It will be tried again automatically.` } });
    return "retry_later";
  };

  try {
    if (!destination && !settlementFor(payment).beforeSend) throw new AirwallexError("This payment has no destination recorded, so it cannot be sent.", { definitive: true });

    // Always look before creating: an earlier attempt (or a process that died mid-call) may have
    // reached Airwallex without our hearing back. One extra read per send is cheap; a second
    // transfer is not.
    const existing = await findTransferByRequestId(requestId);
    if (existing) return await adoptExistingTransfer(paymentId, existing);

    // Nothing exists at Airwallex for this request id. Where the money goes may still be decided (or re-checked)
    // now, from the records as they are at this moment: a payout is held here, never sent, when its account
    // changed or stopped being valid since the batch was approved.
    let target = destination;
    const decide = settlementFor(payment).beforeSend;
    if (decide) {
      const verdict = await decide(payment);
      if (verdict.action === "hold") {
        await recordHeldBeforeSend(paymentId, verdict.reason, verdict.code);
        return "held";
      }
      target = verdict.destination;
    }
    if (!target) throw new AirwallexError("This payment has no destination recorded, so it cannot be sent.", { definitive: true });

    const transfer = await createTransfer({
      requestId,
      amount: payment.amount,
      currency: payment.currency,
      reference: target.reference,
      beneficiary: target.beneficiary,
    });
    return await adoptExistingTransfer(paymentId, transfer);
  } catch (err) {
    if (err instanceof AirwallexError) {
      if (err.isDuplicateRequest) {
        // The same request was already created (an earlier attempt whose answer never reached us,
        // or a concurrent caller). Adopt the transfer it made; never send another.
        try {
          const existing = err.existingTransferId ? await getTransfer(err.existingTransferId) : await findTransferByRequestId(requestId);
          if (existing) return await adoptExistingTransfer(paymentId, existing);
        } catch (lookupErr) {
          if (!(lookupErr instanceof AirwallexError)) throw lookupErr;
        }
        return giveUpOrWait("Airwallex says this transfer was already created, but it could not be looked up.");
      }
      if (err.definitive) {
        await recordFailed(paymentId, err.message, { returned: false, rotateRequestId: false });
        return "failed";
      }
      return giveUpOrWait(err.message);
    }
    throw err;
  }
}

/** An admin retries a failed payment. Same destination, same amount; resets the attempt count. */
export async function retryOutboundPayment(paymentId: string): Promise<SendOutcome> {
  const manual = await prisma.paymentTransaction.findFirst({ where: { id: paymentId, direction: "outbound", channel: "manual" }, select: { id: true } });
  if (manual) throw new ConflictError("This payment is paid by hand, so it is not sent again by the system. Record it as paid instead.");
  const reset = await prisma.paymentTransaction.updateMany({
    where: { id: paymentId, direction: "outbound", channel: "airwallex", status: "failed" },
    data: { status: "pending", sendAttempts: 0, sendClaimedAt: null, failedAt: null },
  });
  if (reset.count === 0) throw new ConflictError("Only a failed payment can be retried");
  return sendOutboundPayment(paymentId);
}

/** Sends every approved-but-unsent payment. Called on an interval by the running server. */
export async function runOutboundSweepOnce(): Promise<number> {
  const pausedTypes: SettlesType[] = [];
  for (const [type, settlement] of settlements) if (await settlement.sendingPaused?.()) pausedTypes.push(type);
  const due = await prisma.paymentTransaction.findMany({
    where: {
      direction: "outbound",
      channel: "airwallex",
      status: "pending",
      ...(pausedTypes.length > 0 ? { NOT: { settlesType: { in: pausedTypes } } } : {}),
      OR: [{ sendClaimedAt: null }, { sendClaimedAt: { lt: new Date(Date.now() - OUTBOUND_SEND_CLAIM_TTL_MS) } }],
    },
    orderBy: { createdAt: "asc" },
    take: 25,
    select: { id: true },
  });
  let attempted = 0;
  for (const row of due) {
    const outcome = await sendOutboundPayment(row.id);
    if (outcome !== "not_claimed") attempted += 1;
  }
  return attempted;
}

export function startOutboundSweeper(intervalMs: number): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runOutboundSweepOnce()
      .catch((err) => console.error("Outbound payment sweep failed:", err instanceof Error ? err.message : err))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

// ---------- settlement webhook ----------

export type TransferEventOutcome =
  | "transfer_completed"
  | "transfer_failed_after_acceptance"
  | "transfer_returned_after_completion"
  | "transfer_event_ignored"
  | "transfer_event_mismatch"
  | "unknown_transfer";

const SETTLED_EVENT = "payout.transfer.paid";
const DEAD_EVENTS = new Set(["payout.transfer.failed", "payout.transfer.cancelled"]);

export function isTransferEvent(eventName: string): boolean {
  return eventName === SETTLED_EVENT || DEAD_EVENTS.has(eventName);
}

const decimalOf = (v: unknown): Prisma.Decimal | null => {
  if (v === null || v === undefined || v === "") return null;
  try {
    return new Prisma.Decimal(String(v));
  } catch {
    return null;
  }
};

/** What is different between a settlement event and the payment it names, in words for a person; null when they
 * agree or the event does not say (a field the event omits is not compared). */
export function describeTransferMismatch(payment: Pick<PaymentTransaction, "amount" | "currency">, data: Record<string, unknown>): string | null {
  const problems: string[] = [];
  const amount = decimalOf(data.transfer_amount ?? data.amount_beneficiary_receives);
  if (amount && !amount.equals(payment.amount)) problems.push(`the bank's notice says ${amount.toFixed(2)} but the transfer we sent was ${payment.amount.toFixed(2)}`);
  const currency = typeof data.transfer_currency === "string" ? data.transfer_currency : null;
  if (currency && currency.toUpperCase() !== payment.currency.toUpperCase()) problems.push(`the bank's notice says the currency is ${currency} but the transfer we sent was in ${payment.currency}`);
  return problems.length > 0 ? `A settlement notice did not match the transfer it named: ${problems.join(", and ")}. Nothing was changed.` : null;
}

/** Handles payout.transfer.paid / .failed / .cancelled. Idempotent: every write is a guarded
 * status transition, so a redelivery does nothing. */
export async function handleTransferEvent(eventName: string, data: Record<string, unknown>): Promise<{ outcome: TransferEventOutcome; paymentTransactionId: string | null }> {
  const transferId = data.id != null ? String(data.id) : null;
  const requestId = data.request_id != null ? String(data.request_id) : null;

  const payment = await prisma.paymentTransaction.findFirst({
    where: { direction: "outbound", OR: [...(transferId ? [{ airwallexRef: transferId }] : []), ...(requestId ? [{ requestId }] : [])] },
  });
  if (!payment) return { outcome: "unknown_transfer", paymentTransactionId: null };
  // A payment paid by hand has no transfer at Airwallex, so a notice naming it describes nothing we sent.
  if (payment.channel === "manual") return { outcome: "transfer_event_ignored", paymentTransactionId: payment.id };

  // The event must describe the transfer we sent. A transfer id or request id that matches while the amount or the
  // currency does not is never acted on: nothing changes, and it is recorded as a finding for a person.
  const mismatch = describeTransferMismatch(payment, data);
  if (mismatch) {
    await recordTransferEventMismatch(payment, transferId ?? requestId ?? payment.id, mismatch);
    return { outcome: "transfer_event_mismatch", paymentTransactionId: payment.id };
  }

  if (payment.status === "pending") {
    // Airwallex told us about a transfer before we finished recording that it accepted it. Fail
    // this delivery so Airwallex sends it again once the acceptance has been committed.
    throw new ConflictError("The transfer this event is about has not been recorded as accepted yet");
  }

  if (eventName === SETTLED_EVENT) {
    if (payment.status !== "submitted") return { outcome: "transfer_event_ignored", paymentTransactionId: payment.id };
    await recordCompleted(payment.id);
    return { outcome: "transfer_completed", paymentTransactionId: payment.id };
  }

  if (DEAD_EVENTS.has(eventName)) {
    const said = typeof data.failure_reason === "string" && data.failure_reason.trim() ? ` Airwallex said: ${data.failure_reason.trim()}` : "";
    if (payment.status === "completed") {
      // Paid is not always final: the bank can return the money later. Never ignored — see recordReturnedAfterCompletion.
      const done = await recordReturnedAfterCompletion(
        payment.id,
        `The bank reported this transfer as delivered, but it then ${eventName.endsWith("cancelled") ? "was cancelled" : "failed"}, so the money has come back to ${BRAND.company}.${said}`,
      );
      return { outcome: done ? "transfer_returned_after_completion" : "transfer_event_ignored", paymentTransactionId: payment.id };
    }
    if (payment.status !== "submitted") return { outcome: "transfer_event_ignored", paymentTransactionId: payment.id };
    await recordFailed(
      payment.id,
      `Airwallex accepted the transfer but it then ${eventName.endsWith("cancelled") ? "was cancelled" : "failed"}, so the money did not reach the recipient.${said}`,
      { returned: true, rotateRequestId: true },
    );
    return { outcome: "transfer_failed_after_acceptance", paymentTransactionId: payment.id };
  }

  return { outcome: "transfer_event_ignored", paymentTransactionId: payment.id };
}
