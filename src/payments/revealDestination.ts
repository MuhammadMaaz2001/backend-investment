import { prisma } from "../lib/prisma";
import { getRedis } from "../lib/redis";
import { AppError, ConflictError, NotFoundError, TooManyRequestsError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { DESTINATION_REVEALS_PER_HOUR, PLATFORM_CURRENCY } from "../config/constants";
import { accountForInvestment } from "./destinationCheck";
import { settlementFor, type OutboundDestination } from "./outbound";
import { destinationFromInvestorAccount, toBeneficiary } from "../refunds/destination";
import type { TransferBeneficiary } from "../lib/airwallex";
import { BRAND } from "../config/brand";

/**
 * Where a payment that is to be paid BY HAND goes, shown whole to the person who has to make the transfer. This is the one place a whole account
 * number or IBAN of an investor or agent is ever returned, so it is held tight:
 *   - payments roles only (the router), and a fresh authenticator code from EVERY role (the route asks for it, not only for the super admin);
 *   - only for an outbound payment on the manual channel that is still waiting to be recorded as paid (`to_record`): not one at Airwallex, not
 *     one that is recorded or has a record waiting;
 *   - only while the payment could still be recorded as paid now (the same checks recording makes: still approved, the person still
 *     qualifies, the account is the one the approver saw), so nobody is shown details they could not pay to;
 *   - counted per administrator per hour, every attempt, so a stolen session cannot read every payee;
 *   - audited (ids and the kind only, never a detail) in the same transaction that reads it, before anything is returned;
 *   - never stored, logged, notified or cached: the response is `no-store`, and admin-web shows it for about a minute and then hides it.
 * Where it comes from: a refund's destination was frozen when it was raised; a payout's, withdrawal's or commission's is the account on file now,
 * which recording re-checks against what the approver saw.
 */

type Meta = { ip?: string | null };

export interface RevealedDestination {
  paymentId: string;
  kind: "refund" | "payout" | "withdrawal" | "commission";
  amount: string;
  currency: string;
  /** What to write in the transfer's reference field, so the recipient's statement and ours agree. */
  suggestedReference: string;
  destination: {
    accountHolderName: string;
    entityType: "individual" | "company";
    firstName: string | null;
    lastName: string | null;
    bankName: string;
    bankCountry: string;
    swiftBic: string;
    iban: string | null;
    accountNumber: string | null;
    routingNumber: string | null;
    address: { street: string; city: string; state: string | null; postcode: string | null; country: string };
  };
  revealedAt: string;
  hideAfterSeconds: number;
}

export const REVEAL_HIDE_AFTER_SECONDS = 60;

/** Counted before the authenticator code is checked, so a wrong code costs a slot too. */
export async function countRevealAttempt(adminId: string): Promise<void> {
  const key = `destination_reveals:${adminId}`;
  const redis = getRedis();
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, 3600);
  if (count > DESTINATION_REVEALS_PER_HOUR) throw new TooManyRequestsError("You have looked at payment destinations too many times in the last hour. Please try again later.", await redis.ttl(key));
}

export async function revealManualDestination(adminId: string, paymentId: string, meta: Meta = {}): Promise<RevealedDestination> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM payment_transactions WHERE id = ${paymentId}::uuid FOR UPDATE`;
    const payment = await tx.paymentTransaction.findFirst({ where: { id: paymentId, direction: "outbound" } });
    if (!payment || !payment.settlesId) throw new NotFoundError("Payment");
    const kind = payment.settlesType;
    if (kind !== "refund" && kind !== "payout" && kind !== "withdrawal" && kind !== "commission") throw new NotFoundError("Payment");

    if (payment.channel !== "manual") throw new AppError(409, "PAYMENT_NOT_MANUAL", "This payment is set to be sent through the bank network, so there is nothing to pay by hand.");
    const live = await tx.manualPaymentRecordItem.count({ where: { paymentTransactionId: payment.id, active: true } });
    if (payment.manualRequestId || live > 0 || !["pending", "failed"].includes(payment.status)) {
      throw new ConflictError("Destination details are shown only while a payment is waiting to be recorded as paid. This one has already been recorded, is waiting for a decision, or is finished.");
    }

    const settlement = settlementFor(payment);
    const verdict = settlement.checkManual ? await settlement.checkManual(tx, payment) : ({ ok: true } as const);
    if (!verdict.ok) throw new ConflictError(`The details are not shown because this payment cannot be paid now: ${verdict.reason}`);

    let beneficiary: TransferBeneficiary | null = null;
    if (kind === "refund") {
      beneficiary = (payment.destination as unknown as OutboundDestination | null)?.beneficiary ?? null;
    } else if (kind === "commission") {
      const row = await tx.commissionPayment.findUnique({ where: { id: payment.settlesId }, select: { agentId: true } });
      const account = row ? await tx.agentBankAccount.findUnique({ where: { agentId: row.agentId } }) : null;
      beneficiary = account ? toBeneficiary(destinationFromInvestorAccount(account, null)) : null;
    } else {
      const row = kind === "payout" ? await tx.payout.findUnique({ where: { id: payment.settlesId }, select: { investmentId: true } }) : await tx.withdrawal.findUnique({ where: { id: payment.settlesId }, select: { investmentId: true } });
      const investment = row ? await tx.investment.findUnique({ where: { id: row.investmentId }, select: { investorId: true, investingAccountId: true } }) : null;
      const account = investment ? await accountForInvestment(tx, investment) : null;
      beneficiary = account ? toBeneficiary(destinationFromInvestorAccount(account, null)) : null;
    }
    if (!beneficiary) throw new ConflictError("There is no complete bank account on file for this payment, so there is nothing to show.");

    // Ids and the kind only: never a detail of the account.
    await auditLog(tx, {
      actor: adminId,
      action: "outbound_destination_revealed",
      entity: "payment_transaction",
      entityId: payment.id,
      details: { settlesType: kind, settlesId: payment.settlesId },
      ip: meta.ip ?? undefined,
    });

    return {
      paymentId: payment.id,
      kind,
      amount: payment.amount.toFixed(2),
      currency: payment.currency || PLATFORM_CURRENCY,
      suggestedReference: `${BRAND.name} ${kind} ${payment.internalRef ?? ""}`.trim(),
      destination: {
        accountHolderName: beneficiary.accountHolderName,
        entityType: beneficiary.entityType,
        firstName: beneficiary.firstName ?? null,
        lastName: beneficiary.lastName ?? null,
        bankName: beneficiary.bankName,
        bankCountry: beneficiary.bankCountry,
        swiftBic: beneficiary.swiftBic,
        iban: beneficiary.iban ?? null,
        accountNumber: beneficiary.accountNumber ?? null,
        routingNumber: beneficiary.routingNumber ?? null,
        address: { street: beneficiary.address.street, city: beneficiary.address.city, state: beneficiary.address.state ?? null, postcode: beneficiary.address.postcode ?? null, country: beneficiary.address.country },
      },
      revealedAt: new Date().toISOString(),
      hideAfterSeconds: REVEAL_HIDE_AFTER_SECONDS,
    };
  });
}
