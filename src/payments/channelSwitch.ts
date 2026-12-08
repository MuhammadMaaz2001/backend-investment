import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import { AppError, ConflictError, NotFoundError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { AirwallexError, findTransferByRequestId } from "../lib/airwallex";
import { DEAD_TRANSFER_STATUSES, attemptOf, requestIdFor } from "./outbound";
import { NOT_CONNECTED_TEXT } from "./channel";
import { needsAirwallexCheck, toAirwallexBlock, toManualBlock } from "./switchRules";

/**
 * "Pay manually instead": moves ONE outbound payment from the Airwallex rail to the manual one, and back while nothing has been recorded.
 *
 * The one rule is that money never goes twice. So a payment moves to manual only while nothing of it can be at Airwallex:
 *   - it has no Airwallex id, is `pending` or `failed`, and no send is claimed (checked here, and again by the database trigger
 *     payment_transactions_channel_guard, which also refuses a payment with a live manual record, a completed one, and a deposit);
 *   - if a send was EVER attempted (send_attempts > 0, or it failed), Airwallex is asked, for every request id this payment has used, and
 *     must hold no live transfer for it. If Airwallex cannot be asked, the answer is "not now" - never "go ahead". The proof is stamped
 *     (airwallex_cleared_at), because the trigger refuses an attempted payment without it;
 *   - the write itself is guarded on exactly what was checked (status, attempts, no claim), so a send that started in between wins, never both.
 * Nothing here moves money or touches the ledger: the payment simply stops being the sender's, and waits for someone to record it as paid.
 */

const MOVABLE_STATUSES = ["pending", "failed"] as const;

type Meta = { ip?: string | null };

export interface ChannelSwitchResult {
  paymentId: string;
  channel: "airwallex" | "manual";
  status: string;
}

async function loadOutbound(paymentId: string) {
  const payment = await prisma.paymentTransaction.findFirst({ where: { id: paymentId, direction: "outbound" } });
  if (!payment) throw new NotFoundError("Payment");
  return payment;
}

async function hasLiveManualRecord(paymentId: string): Promise<boolean> {
  return (await prisma.manualPaymentRecordItem.count({ where: { paymentTransactionId: paymentId, active: true } })) > 0;
}

/** Asks Airwallex whether any attempt of this payment became a live transfer. Throws a 409 if one did, a 503 if it could not be asked. */
async function assertNothingLiveAtAirwallex(payment: { id: string; requestId: string | null }): Promise<void> {
  const attempts = attemptOf(payment.requestId);
  try {
    for (let n = 1; n <= attempts; n += 1) {
      const transfer = await findTransferByRequestId(requestIdFor(payment.id, n));
      if (transfer && !DEAD_TRANSFER_STATUSES.has(transfer.status)) {
        throw new AppError(409, "ALREADY_WITH_AIRWALLEX", "Airwallex already has this payment, so it cannot be paid by hand. Wait for its outcome instead.");
      }
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err instanceof AirwallexError) {
      throw new AppError(503, "AIRWALLEX_CHECK_FAILED", "Airwallex could not be asked whether it already has this payment, so it was not moved to manual. Try again in a few minutes.");
    }
    throw err;
  }
}

export async function switchPaymentToManual(adminId: string, paymentId: string, reason: string, meta: Meta = {}): Promise<ChannelSwitchResult> {
  const payment = await loadOutbound(paymentId);
  if (payment.channel === "manual") return { paymentId, channel: "manual", status: payment.status };

  // The rules the admin reads show as canSwitchToManual (payments/switchRules.ts): one copy.
  const block = toManualBlock(payment, await hasLiveManualRecord(paymentId));
  if (block?.kind === "already_with_airwallex") throw new AppError(409, "ALREADY_WITH_AIRWALLEX", block.message);
  if (block) throw new ConflictError(block.message);

  const needsCheck = needsAirwallexCheck(payment);
  if (needsCheck) {
    if (!env.AIRWALLEX_CONNECTED) throw new AppError(409, "AIRWALLEX_NOT_CONNECTED", NOT_CONNECTED_TEXT);
    await assertNothingLiveAtAirwallex(payment);
  }

  await prisma.$transaction(async (tx) => {
    // Exactly what was checked above; a send that began since leaves nothing to update.
    const moved = await tx.paymentTransaction.updateMany({
      where: { id: paymentId, direction: "outbound", channel: "airwallex", status: payment.status, airwallexRef: null, sendClaimedAt: null, sendAttempts: payment.sendAttempts },
      data: { channel: "manual", ...(needsCheck ? { airwallexClearedAt: new Date() } : {}) },
    });
    if (moved.count === 0) throw new ConflictError("This payment changed while it was being moved, so it was left as it was. Look at it again.");
    await auditLog(tx, {
      actor: adminId,
      action: "outbound_payment_moved_to_manual",
      entity: "payment_transaction",
      entityId: paymentId,
      details: { settlesType: payment.settlesType, settlesId: payment.settlesId, reason, checkedWithAirwallex: needsCheck },
      ip: meta.ip ?? undefined,
    });
  });
  return { paymentId, channel: "manual", status: payment.status };
}

export async function switchPaymentToAirwallex(adminId: string, paymentId: string, meta: Meta = {}): Promise<ChannelSwitchResult> {
  if (!env.AIRWALLEX_CONNECTED) throw new AppError(409, "AIRWALLEX_NOT_CONNECTED", NOT_CONNECTED_TEXT);
  const payment = await loadOutbound(paymentId);
  if (payment.channel === "airwallex") return { paymentId, channel: "airwallex", status: payment.status };
  const block = toAirwallexBlock(payment, await hasLiveManualRecord(paymentId), true);
  if (block) throw new ConflictError(block.message);

  await prisma.$transaction(async (tx) => {
    const moved = await tx.paymentTransaction.updateMany({
      where: { id: paymentId, direction: "outbound", channel: "manual", manualRequestId: null, status: { in: [...MOVABLE_STATUSES] } },
      data: { channel: "airwallex" },
    });
    if (moved.count === 0) throw new ConflictError("This payment changed while it was being moved, so it was left as it was. Look at it again.");
    await auditLog(tx, {
      actor: adminId,
      action: "outbound_payment_moved_to_airwallex",
      entity: "payment_transaction",
      entityId: paymentId,
      details: { settlesType: payment.settlesType, settlesId: payment.settlesId },
      ip: meta.ip ?? undefined,
    });
  });
  return { paymentId, channel: "airwallex", status: payment.status };
}
