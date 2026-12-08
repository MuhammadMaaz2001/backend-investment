import { lockInvestment } from "../payments/detach";
import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import type { Investment, InvestingAccount, PaymentTransaction, Reconciliation, Refund, RefundSource, RefundStatus } from "../generated/prisma/client";
import { AppError, ConflictError, NotFoundError } from "../errors/AppError";
import { auditLog } from "../lib/auditLog";
import { actorOf, resolveActors } from "../lib/actors";
import { postTransaction } from "../ledger/service";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { BANK_FEE_TRANSACTION_TYPE, bankFeePostings } from "../ledger/bankFee";
import {
  registerApprovalAction,
  type ApprovalDb,
  type ApprovalExecutionContext,
  type ApprovalExecutionResult,
  type ApprovalSubject,
  type ApprovalSubjectEntry,
} from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit, viewerCanDecideOrRaised } from "../approvals/service";
import { SYSTEM_EVENT_ACTOR, adminEventActor, approvalDeciderActor, transitionInvestment } from "../investments/events";
import { normalizeRfidFilter } from "../investors/rfidFormat";
import { enqueueDispatch, notify, notifyMany } from "../notifications/service";
import { findOverpaymentExcess } from "./summary";
import { notifyInvestorOfReturnedTransfer } from "../payments/returnNotice";
import { isDepositHeldInSuspense } from "../payments/suspense";
import { accountBlock as sharedAccountBlock, accountForInvestment } from "../payments/destinationCheck";
import { accountValidationRequired } from "../payments/channel";
import { NO_PAYMENT_VIEW, manualViewsFor } from "../payments/manualView";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { PAYMENTS_ADMIN_ROLES, PLATFORM_CURRENCY, PLATFORM_LEDGER_OWNER_ID, REFUND_APPROVER_ROLES, SYSTEM_ACTOR_ID } from "../config/constants";
import { attemptOf, createOutboundPaymentInTx, registerOutboundSettlement, retryOutboundPayment, type OutboundDestination } from "../payments/outbound";
import type { AirwallexTransfer } from "../lib/airwallex";
import {
  asDestination,
  destinationForRead,
  destinationFromAdminInput,
  destinationFromInvestorAccount,
  redactRefundPayload,
  refundApprovalPayload,
  toBeneficiary,
  maskAccountReference,
  type RefundDestination,
} from "./destination";
import { bankAccountView, evaluateAccountReadiness, maskReference, shapeFromAccount, type BankReadiness } from "../investors/bank/account";
import { describeBankDetailsChange } from "./bankChange";
import { assertSenderAccountAccepted } from "./senderAccount";
import type { CancelRefundInput, CreateRefundInput, ListRefundsQueryInput, PreviewRefundQueryInput } from "./schema";
import { BRAND } from "../config/brand";

/**
 * Refunds — Slice 3, 6.8a. Money that arrived and can't become an investment (no reference, an
 * amount far off, a compliance hold, an investor changing their mind before activation) goes back
 * out through Airwallex. See CLAUDE.md's refunds entry for the design; in short:
 *
 *   raise      (finance_admin | admin | super_admin) against ONE source — a deposit held in suspense
 *              (a reconciliation), an investment funded but not yet activated, or the excess of an
 *              overpayment on an activated investment. Creates the refund (pending_approval) and an
 *              approval request; nothing is sent.
 *   approve    (admin | super_admin, never the requester — the approvals framework's own rule).
 *              Inside the approval's transaction: the source is re-checked, the investment / deposit
 *              is marked as being refunded (so nothing else can claim the money — activation, a
 *              manual match), and the outbound payment is created (pending). An overpayment's
 *              excess marks nothing: its investment is active and stays exactly as it is.
 *   send       payments/outbound.ts sends it (background sweeper, or an admin's retry).
 *   accepted   Airwallex accepted the transfer: the ledger postings are written in the same
 *              transaction that records the acceptance, including the fee Airwallex charged.
 *   settled    the webhook marks it completed.
 *
 * The ledger is written when Airwallex accepts the transfer, not at approval: until then the money
 * has not left, and the ledger keeps saying so. A transfer that is refused, or fails without ever
 * being accepted, leaves the ledger untouched.
 */

const ACTIVE_STATUSES: RefundStatus[] = ["pending_approval", "queued", "failed", "sent", "completed"];
const FUNDED_BEFORE_ACTIVATION: Investment["status"][] = ["funding_received", "funding_shortfall", "pending_approval"];
/** The reconciliation of the deposit that funded an investment, in any state it can have once matched. */
const FUNDING_RECONCILIATION_STATUSES: Reconciliation["status"][] = ["matched", "resolved", "reversed_after_activation"];

const INVESTMENT_STATUS_PHRASE: Record<string, string> = {
  draft: "not signed yet",
  docs_signed: "signed but not yet funded",
  pending_funding: "waiting for the investor's payment",
  funding_received: "funded",
  funding_shortfall: "funded, but short of the agreed amount",
  pending_approval: "funded and waiting for activation",
  active: "already active, so its money is locked in",
  matured: "already matured",
  funding_reversed: "already reversed by the bank",
  withdrawn: "already withdrawn",
  cancelled: "cancelled",
};

const RECONCILIATION_STATUS_PHRASE: Record<string, string> = {
  pending: "still being processed",
  matched: "matched to an investment",
  resolved: "matched to an investment",
  reversed: "reversed by the bank",
  reversed_after_activation: "reversed by the bank after its investment was activated",
  refunded: "already refunded",
};

const usd = (amount: Prisma.Decimal) => `$${amount.toFixed(2)}`;

// ==========================================================
// Loading and checking the source
// ==========================================================

interface LoadedSource {
  sourceType: RefundSource;
  sourceId: string;
  amount: Prisma.Decimal | null;
  currency: string | null;
  /** The deposit's reconciliation, when there is one. */
  reconciliation: (Reconciliation & { paymentTransaction: PaymentTransaction }) | null;
  investment: Investment | null;
  investorId: string | null;
  payerName: string | null;
  /** Why a refund can't be raised right now, in words for an admin; null when it can. */
  blockedReason: string | null;
}

async function loadSource(db: Prisma.TransactionClient, sourceType: RefundSource, sourceId: string): Promise<LoadedSource> {
  if (sourceType === "reconciliation") {
    const reconciliation = await db.reconciliation.findUnique({ where: { id: sourceId }, include: { paymentTransaction: true } });
    if (!reconciliation) throw new NotFoundError("Reconciliation");
    const payment = reconciliation.paymentTransaction;
    const investment = reconciliation.investmentId ? await db.investment.findUnique({ where: { id: reconciliation.investmentId } }) : null;

    let blockedReason: string | null = null;
    if (reconciliation.status !== "exception" && reconciliation.status !== "mismatched") {
      blockedReason = `This deposit is not being held for review — it is ${RECONCILIATION_STATUS_PHRASE[reconciliation.status] ?? "not held"} — so there is nothing to refund from here.${
        reconciliation.status === "matched" || reconciliation.status === "resolved" ? " To return an investor's funded payment, refund the investment instead." : ""
      }`;
    } else if (payment.status !== "completed") {
      blockedReason = "The bank has taken this deposit back, so there is nothing to refund.";
    } else if (payment.currency !== PLATFORM_CURRENCY) {
      blockedReason = `Only US dollar deposits can be refunded here, and this one is in ${payment.currency}.`;
    } else if (!(await isDepositHeldInSuspense(db, reconciliation.id))) {
      blockedReason = "This deposit is no longer held aside, so there is nothing left to refund.";
    } else if (await db.refund.findFirst({ where: { reconciliationId: reconciliation.id, status: { in: ACTIVE_STATUSES } }, select: { id: true } })) {
      blockedReason = "A refund for this deposit is already in progress.";
    } else if (await db.approvalRequest.findFirst({ where: { entityType: "reconciliation", action: "manual_match", entityId: reconciliation.id, status: "pending" }, select: { id: true } })) {
      blockedReason = "A match for this deposit is waiting for confirmation. Reject that first if the money should be returned instead.";
    }

    return {
      sourceType,
      sourceId,
      amount: payment.amount,
      currency: payment.currency,
      reconciliation,
      investment,
      investorId: investment?.investorId ?? null,
      payerName: payment.payerName,
      blockedReason,
    };
  }

  if (sourceType === "overpayment") return loadOverpaymentSource(db, sourceId);

  const investment = await db.investment.findUnique({ where: { id: sourceId } });
  if (!investment) throw new NotFoundError("Investment");
  const reconciliation = await db.reconciliation.findFirst({
    where: { investmentId: investment.id, status: { in: ["matched", "resolved"] } },
    include: { paymentTransaction: true },
    orderBy: { reconciledAt: "desc" },
  });

  let blockedReason: string | null = null;
  if (!FUNDED_BEFORE_ACTIVATION.includes(investment.status)) {
    blockedReason = `Only an investment that has been funded but not yet activated can be refunded, and this one is ${INVESTMENT_STATUS_PHRASE[investment.status] ?? "not in that state"}.`;
  } else if (investment.amountReceived === null) {
    blockedReason = "No payment has been recorded for this investment, so there is nothing to refund.";
  } else if (await db.refund.findFirst({ where: { investmentId: investment.id, source: "investment", status: { in: ACTIVE_STATUSES } }, select: { id: true } })) {
    blockedReason = "A refund for this investment is already in progress.";
  }

  return {
    sourceType,
    sourceId,
    amount: investment.amountReceived,
    currency: investment.currency,
    reconciliation,
    investment,
    investorId: investment.investorId,
    payerName: reconciliation?.paymentTransaction.payerName ?? null,
    blockedReason,
  };
}

/**
 * An overpayment's excess: the part of an investment's deposit above its committed amount, which
 * activation set aside in suspense (investments/activation.ts). Unlike the other two sources the
 * investment is otherwise fine — active, its capital deployed — and stays exactly as it is; only the
 * excess is returned, so the amount comes from the ledger's own record of what was set aside rather
 * than from the investment, and the investment is never touched.
 */
async function loadOverpaymentSource(db: Prisma.TransactionClient, investmentId: string): Promise<LoadedSource> {
  const investment = await db.investment.findUnique({ where: { id: investmentId } });
  if (!investment) throw new NotFoundError("Investment");
  const excess = await findOverpaymentExcess(db, investment.id);
  // The deposit that funded it, for the sender's name and to tell if the bank has since taken it back.
  const reconciliation = await db.reconciliation.findFirst({
    where: { investmentId: investment.id, status: { in: FUNDING_RECONCILIATION_STATUSES } },
    include: { paymentTransaction: true },
    orderBy: { reconciledAt: "desc" },
  });

  let blockedReason: string | null = null;
  const existing = await db.refund.findFirst({ where: { investmentId: investment.id, source: "overpayment", status: { in: ACTIVE_STATUSES } }, select: { status: true } });
  if (!excess) {
    blockedReason = FUNDED_BEFORE_ACTIVATION.includes(investment.status)
      ? "The extra money is only set aside once the investment is activated. Until then, activate it, or refund the investor's whole payment from the investment."
      : "No overpayment was set aside for this investment, so there is nothing to refund.";
  } else if (existing) {
    blockedReason = existing.status === "sent" || existing.status === "completed" ? "The excess of this payment has already been refunded." : "A refund for this overpayment is already in progress.";
  } else if (investment.currency !== PLATFORM_CURRENCY) {
    blockedReason = `Only US dollar payments can be refunded here, and this one is in ${investment.currency}.`;
  } else if (reconciliation?.status === "reversed_after_activation") {
    blockedReason = "The bank has taken this investment's deposit back, so the money is not there to return. Review it with the deposit's reconciliation instead.";
  }

  return {
    sourceType: "overpayment",
    sourceId: investmentId,
    amount: excess,
    currency: investment.currency,
    reconciliation: reconciliation?.status === "reversed_after_activation" ? null : (reconciliation ?? null),
    investment,
    investorId: investment.investorId,
    payerName: reconciliation?.paymentTransaction.payerName ?? null,
    blockedReason,
  };
}

async function latestInvestingAccount(db: Prisma.TransactionClient, investorId: string): Promise<InvestingAccount | null> {
  return db.investingAccount.findFirst({ where: { investorId }, orderBy: { createdAt: "desc" } });
}

/**
 * Which account an investor's refund goes to: the one their investment is linked to (the same one its
 * payouts follow). Only a deposit with no investment falls back to the investor's newest account. An
 * investment that isn't linked to an account yet has none, and the caller refuses plainly like any
 * missing detail. The account's details are read ONCE, when the refund is raised, and frozen onto the
 * refund: a change the investor makes afterwards never redirects it.
 */
async function accountForRefund(db: Prisma.TransactionClient, source: { investorId: string | null; investment: Investment | null }): Promise<InvestingAccount | null> {
  if (!source.investorId) return null;
  if (!source.investment) return latestInvestingAccount(db, source.investorId);
  return accountForInvestment(db, { investorId: source.investorId, investingAccountId: source.investment.investingAccountId });
}

// ==========================================================
// Preview — what an admin needs to know before raising one
// ==========================================================

/** Why an investor's account cannot be refunded to yet, in words for an admin; null when it can. */
function refundBlockedByAccount(account: InvestingAccount | null, readiness: BankReadiness, requireValidated: boolean): { code: "REFUND_DESTINATION_INCOMPLETE" | "REFUND_DESTINATION_NOT_VALIDATED" | "REFUND_DESTINATION_REFUSED"; message: string; missing: string[] } | null {
  // The decision is the shared one (payments/destinationCheck.ts, also used by payouts); only the words are a refund's.
  const block = sharedAccountBlock(account, readiness, { requireValidated });
  if (!block) return null;
  if (block.kind === "incomplete") {
    return {
      code: "REFUND_DESTINATION_INCOMPLETE",
      message: `The investor has not finished adding their payout bank account (missing or needing a fix: ${block.missing.join(", ")}). Ask them to add it, then raise the refund.`,
      missing: block.missing,
    };
  }
  if (block.kind === "refused") {
    return {
      code: "REFUND_DESTINATION_REFUSED",
      message: `The bank network did not accept the investor's payout bank details${block.validationMessage ? `: ${block.validationMessage}` : "."} Ask them to correct and re-enter them, then raise the refund.`,
      missing: [],
    };
  }
  return {
    code: "REFUND_DESTINATION_NOT_VALIDATED",
    message: "The investor's payout bank details have not been checked with the bank network yet, so a refund can't be sent to them. They are rechecked automatically every few minutes; try again shortly.",
    missing: [],
  };
}

export async function previewRefund(query: PreviewRefundQueryInput) {
  const source = await loadSource(prisma, query.sourceType, query.sourceId);
  const investor = source.investorId ? await prisma.investorProfile.findUnique({ where: { id: source.investorId } }) : null;
  const account = investor ? await accountForRefund(prisma, source) : null;
  const readiness = evaluateAccountReadiness(account);
  const accountBlock = investor ? refundBlockedByAccount(account, readiness, await accountValidationRequired(prisma)) : null;
  const bank = account ? shapeFromAccount(account).bankDetails : null;

  const blocked = source.blockedReason ?? accountBlock?.message ?? null;

  return {
    sourceType: source.sourceType,
    sourceId: source.sourceId,
    canRaise: blocked === null,
    blockedReason: blocked,
    amount: source.amount ? source.amount.toFixed(2) : null,
    currency: source.currency,
    investmentRef: source.investment?.internalRef ?? null,
    investor: investor ? { id: investor.id, name: investor.fullName } : null,
    payerName: source.payerName,
    destination: {
      mode: investor ? ("investor_account" as const) : ("admin_supplied" as const),
      investorAccount:
        investor && account && bank
          ? {
              accountHolderName: account.legalName,
              entityType: account.type,
              bankName: bank.bankName ?? null,
              bankCountry: bank.country ?? null,
              accountReference: maskReference(bank.iban ?? bank.accountNumber ?? null),
              swiftBic: bank.swiftBic ?? null,
              validationStatus: account.validationStatus,
              bankDetailsChange: describeBankDetailsChange({
                destination: { source: "investor_account", detailsChangedAt: account.detailsChangedAt ? account.detailsChangedAt.toISOString() : null },
                raisedAt: new Date(),
                currentChangedAt: account.detailsChangedAt,
              }),
            }
          : null,
      missing: accountBlock?.missing ?? [],
    },
  };
}

// ==========================================================
// Raising
// ==========================================================

/** There is no rejection hook in the approvals framework, so a refund whose approval was rejected
 * is marked rejected the next time anyone looks (and before anything checks whether one is
 * "in progress"). The money never moved, so nothing else needs undoing. */
async function settleRejectedRefunds(): Promise<void> {
  await prisma.$executeRaw`
    UPDATE refunds SET status = 'rejected', updated_at = ${new Date()}
    WHERE status = 'pending_approval'
      AND approval_request_id IN (SELECT id FROM approval_requests WHERE status = 'rejected')
  `;
}

export async function raiseRefund(adminId: string, adminRoles: string[], input: CreateRefundInput, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  await settleRejectedRefunds();

  const source = await loadSource(prisma, input.sourceType, input.sourceId);
  if (source.blockedReason) throw new ConflictError(source.blockedReason);
  const amount = source.amount!;

  let destination: RefundDestination;
  if (source.investorId) {
    if (input.bankAccount) {
      throw new AppError(422, "REFUND_ACCOUNT_NOT_ALLOWED", "This money belongs to an investor, so it is refunded to their own account on file. Remove the bank account you supplied.");
    }
    if (input.beneficiaryAddress) {
      throw new AppError(422, "REFUND_ADDRESS_NOT_ALLOWED", "This money belongs to an investor, so it is refunded to the address on their own payout account. Remove the address you supplied.");
    }
    const account = await accountForRefund(prisma, source);
    const block = refundBlockedByAccount(account, evaluateAccountReadiness(account), await accountValidationRequired(prisma));
    if (block || !account) {
      throw new AppError(422, block?.code ?? "REFUND_DESTINATION_INCOMPLETE", block?.message ?? "The investor has not finished adding their payout bank account. Ask them to add it, then raise the refund.", { missing: block?.missing ?? [] });
    }
    destination = destinationFromInvestorAccount(account, source.payerName);
  } else {
    if (!input.bankAccount) {
      throw new AppError(
        422,
        "REFUND_DESTINATION_REQUIRED",
        "No investor can be identified for this deposit, so there is no account on file to refund to. Supply the bank account the sender wants it returned to.",
      );
    }
    if (!input.beneficiaryAddress) {
      throw new AppError(422, "REFUND_DESTINATION_REQUIRED", "The address of whoever the money is going back to is required, with the bank account.");
    }
    destination = destinationFromAdminInput(input.bankAccount, input.beneficiaryAddress, source.payerName);
    if (destination.payerNameMatchesAccountHolder === false) {
      throw new AppError(
        422,
        "REFUND_PAYER_MISMATCH",
        `The account holder's name doesn't match the name on the incoming payment (${source.payerName}). An unidentified deposit can only be returned to whoever sent it.`,
      );
    }
    // An account an admin typed has never been looked at: check it (our rules, then Airwallex) before anyone is asked to approve it.
    await assertSenderAccountAccepted(destination);
  }

  const reasonLine = input.reason;
  const description =
    input.sourceType === "overpayment"
      ? `Return the ${usd(amount)} paid over the agreed amount for investment ${source.investment!.internalRef} to the account on file. The investment itself is not changed.`
      : source.investment
      ? `Return ${usd(amount)} for investment ${source.investment.internalRef} to the account on file.`
      : `Return ${usd(amount)} of an unmatched deposit to its sender${source.payerName ? ` (${source.payerName})` : ""}.`;

  let refundId: string;
  let notificationIds: string[];
  let afterCommit: (() => Promise<void>) | undefined;
  try {
    ({ refundId, notificationIds, afterCommit } = await prisma.$transaction(async (tx) => {
      // A refund of source "investment"/"overpayment" and a shortfall top-up on the SAME
      // investment (investments/activation.ts's applyShortfallTopUpInTx) must always serialize —
      // without this lock, a top-up could change amountReceived out from under a refund being
      // raised for the stale `amount` captured above, or this raise could land between a top-up's
      // own (unlocked) pre-check and its locked re-check and go unseen. `source` above was loaded
      // before this transaction started, so re-verify the one fact that actually matters under
      // the lock — that `amount` still matches what's really there — rather than trust it.
      if ((input.sourceType === "investment" || input.sourceType === "overpayment") && source.investment) {
        // lockInvestment, not a bare row lock: an investment in a pool must take the pool's locks first (pools/locks.ts).
        await lockInvestment(tx, source.investment.id);

        if (input.sourceType === "investment") {
          const freshInvestment = await tx.investment.findUniqueOrThrow({ where: { id: source.investment.id } });
          if (!FUNDED_BEFORE_ACTIVATION.includes(freshInvestment.status) || !freshInvestment.amountReceived?.equals(amount)) {
            throw new ConflictError("This investment has changed since this refund was being raised — please try again.");
          }
        } else {
          const freshExcess = await findOverpaymentExcess(tx, source.investment.id);
          if (!freshExcess || !freshExcess.equals(amount)) {
            throw new ConflictError("This investment's overpayment has changed since this refund was being raised — please try again.");
          }
        }
      }

      const now = new Date();
      // The refund is linked to its approval request BEFORE the request is raised: when the super
      // admin raises, the request executes inside raiseApprovalRequestInTx and its execute() works
      // from this refund, so the link and the audit entry must already exist by then.
      const approvalRequestId = randomUUID();
      const refund = await tx.refund.create({
        data: {
          source: input.sourceType,
          status: "pending_approval",
          reconciliationId: source.reconciliation?.id ?? null,
          investmentId: source.investment?.id ?? null,
          investorId: source.investorId,
          amount,
          currency: source.currency!,
          reason: reasonLine,
          destination: destination as unknown as Prisma.InputJsonValue,
          approvalRequestId,
          requestedBy: adminId,
          createdAt: now,
          updatedAt: now,
        },
      });

      await auditLog(tx, {
        actor: adminId,
        action: "refund_raised",
        entity: "refund",
        entityId: refund.id,
        details: {
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          amount: amount.toFixed(2),
          destinationSource: destination.source,
          payerNameMatchesAccountHolder: destination.payerNameMatchesAccountHolder,
          approvalRequestId,
        },
        ip: meta.ip ?? undefined,
      });

      const approval = await raiseApprovalRequestInTx(
        tx,
        adminId,
        adminRoles,
        {
          requestId: approvalRequestId,
          entityType: "refund",
          action: "send",
          entityId: refund.id,
          requestedAmount: amount.toString(),
          remarks: `${description} Reason: ${reasonLine}`,
          payload: refundApprovalPayload({ refundId: refund.id, sourceType: input.sourceType, sourceId: input.sourceId, amount: amount.toFixed(2), currency: source.currency, destination }),
        },
        meta,
      );

      // The approvers-minus-maker email is now the generic approvals raise hook (registered
      // below with raiseNotificationType: "payments.refund_awaiting_approval") — not duplicated
      // here.
      return { refundId: refund.id, notificationIds: approval.notificationIds, afterCommit: approval.afterCommit };
    }));
  } catch (err) {
    // The partial unique indexes: two raises for the same money at once. One wins.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new ConflictError("A refund for this money is already in progress.");
    }
    throw err;
  }
  await enqueueDispatch(notificationIds);
  await runAfterCommit(afterCommit);

  const refund = await getRefund(refundId);
  return { refund: refund.refund, approvalRequestId: refund.refund.approvalRequestId! };
}

// ==========================================================
// The approval — registered like every other action; nothing in the framework changes
// ==========================================================

async function computeRefundFingerprint(tx: Prisma.TransactionClient, refundId: string): Promise<string> {
  const refund = await tx.refund.findUnique({ where: { id: refundId } });
  if (!refund) return "missing";
  let state = "none";
  if (refund.source === "reconciliation" && refund.reconciliationId) {
    const rec = await tx.reconciliation.findUnique({ where: { id: refund.reconciliationId }, include: { paymentTransaction: { select: { status: true } } } });
    state = rec ? `${rec.status}:${rec.paymentTransaction.status}` : "missing";
  } else if (refund.source === "overpayment" && refund.investmentId) {
    // What matters is the excess still being set aside and the deposit still being there; the
    // investment's own status moving on (active -> matured) changes nothing about this money.
    const excess = await findOverpaymentExcess(tx, refund.investmentId);
    const rec = refund.reconciliationId ? await tx.reconciliation.findUnique({ where: { id: refund.reconciliationId }, select: { status: true } }) : null;
    state = `${excess?.toString() ?? "none"}:${rec?.status ?? "none"}`;
  } else if (refund.investmentId) {
    const inv = await tx.investment.findUnique({ where: { id: refund.investmentId }, select: { status: true, amountReceived: true } });
    state = inv ? `${inv.status}:${inv.amountReceived?.toString() ?? "null"}` : "missing";
  }
  return `${refund.status}|${state}`;
}

/** The details-changed time NOW of each account a set of refunds was raised to, in one query — so "changed
 * again after this refund was raised" can be told without a lookup per row. */
async function currentChangeTimes(db: ApprovalDb | typeof prisma, destinations: RefundDestination[]): Promise<Map<string, Date | null>> {
  const ids = [...new Set(destinations.map((d) => d.accountId).filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return new Map();
  const accounts = await db.investingAccount.findMany({ where: { id: { in: ids } }, select: { id: true, detailsChangedAt: true } });
  return new Map(accounts.map((a) => [a.id, a.detailsChangedAt]));
}

function changeFor(refund: { destination: Prisma.JsonValue; createdAt: Date }, currentTimes: Map<string, Date | null>) {
  const destination = asDestination(refund.destination);
  return describeBankDetailsChange({
    destination,
    raisedAt: refund.createdAt,
    currentChangedAt: destination.accountId ? currentTimes.get(destination.accountId) : undefined,
  });
}

/** Who every one of these refunds concerns, for the Approval Center — batched across the whole
 * page (one query), never once per row. See registry.ts's doc comment on resolveSubjects. */
async function resolveRefundSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const refunds = await db.refund.findMany({
    where: { id: { in: entries.map((e) => e.entityId) } },
    include: {
      investment: { select: { internalRef: true, package: { select: { name: true } } } },
      investor: { select: { fullName: true, investorRfid: true, user: { select: { email: true } } } },
    },
  });
  const byId = new Map(refunds.map((r) => [r.id, r]));
  const currentTimes = await currentChangeTimes(db, refunds.map((r) => asDestination(r.destination)));
  const result = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const refund = byId.get(entry.entityId);
    if (!refund) continue;
    const change = changeFor(refund, currentTimes);
    result.set(entry.key, {
      investorId: refund.investorId,
      investorName: refund.investor?.fullName ?? null,
      investorEmail: refund.investor?.user.email ?? null,
      investorRfid: refund.investor?.investorRfid ?? null,
      investmentId: refund.investmentId,
      internalRef: refund.investment?.internalRef ?? null,
      packageName: refund.investment?.package.name ?? null,
      accountLast4: null,
      accountDetailsChangedAt: change?.changedAt ?? null,
      accountDetailsNote: change?.note ?? null,
      accountChangedAfterRaised: change ? change.changedAfterRaised : null,
      amount: refund.amount.toFixed(2),
      currency: refund.currency,
    });
  }
  return result;
}

async function describeRefund(refundId: string, reveal = false): Promise<Record<string, unknown> | null> {
  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    include: { investment: { select: { internalRef: true } }, investor: { select: { fullName: true, user: { select: { email: true } } } } },
  });
  if (!refund) return null;
  const destination = asDestination(refund.destination);
  const change = changeFor(refund, await currentChangeTimes(prisma, [destination]));
  return {
    refundStatus: refund.status,
    sourceType: refund.source,
    amount: refund.amount.toFixed(2),
    currency: refund.currency,
    reason: refund.reason,
    investmentRef: refund.investment?.internalRef ?? null,
    investorName: refund.investor?.fullName ?? null,
    investorEmail: refund.investor?.user.email ?? null,
    payerName: destination.payerName,
    destinationSource: destination.source,
    // The approver checks where the money is going from the holder, the bank, the SWIFT/BIC, the address and the
    // last four characters of the account. The whole account number, IBAN and clearing code appear only when
    // `reveal` (the single detail, a viewer who can decide it or raised it) and an admin typed the account in.
    destination: {
      accountHolderName: destination.accountHolderName,
      entityType: destination.entityType,
      bankName: destination.bankName,
      bankCountry: destination.bankCountry,
      ...(reveal && destination.source === "admin_supplied"
        ? { iban: destination.iban, accountNumber: destination.accountNumber, routingNumber: destination.routingNumber }
        : { iban: maskReference(destination.iban), accountNumber: maskReference(destination.accountNumber) }),
      swiftBic: destination.swiftBic,
      address: destination.address,
    },
    payerNameMatchesAccountHolder: destination.payerNameMatchesAccountHolder,
    // How recently the investor's bank details changed (and whether again after the raise) — what an
    // approver most needs to weigh before sending money to an account.
    bankDetailsChange: change,
  };
}

/**
 * Runs inside the approval's own transaction, exactly once, when a different admin approves. Does
 * NOT send anything (an HTTP call can't be rolled back); it makes the refund real: re-checks the
 * source, marks the investment / deposit as being refunded so nothing else can claim the money, and
 * creates the outbound payment for payments/outbound.ts to send.
 */
async function executeRefundApproval(tx: Prisma.TransactionClient, ctx: ApprovalExecutionContext): Promise<ApprovalExecutionResult | void> {
  const refund = await tx.refund.findUnique({ where: { id: ctx.entityId } });
  if (!refund) throw new NotFoundError("Refund");
  // Only the approval request this refund is linked to may send it: a request of the same kind that is not the refund's own
  // current one (a stale or crafted one naming this refund) must never move its money.
  if (refund.approvalRequestId !== ctx.requestId) {
    throw new ConflictError("This approval is not the current request for this refund, so it can't send it.");
  }

  // Exactly-once: only a refund still waiting for approval can be approved into the queue.
  const claimed = await tx.refund.updateMany({ where: { id: refund.id, status: "pending_approval" }, data: { status: "queued", updatedAt: new Date() } });
  if (claimed.count === 0) throw new ConflictError("This refund is no longer waiting for approval.");

  const destination = asDestination(refund.destination);
  let investmentStatusBefore: Investment["status"] | null = null;
  let reconciliationStatusBefore: Reconciliation["status"] | null = null;
  let internalRef: string | null = null;

  if (refund.source === "reconciliation") {
    const rec = await tx.reconciliation.findUnique({ where: { id: refund.reconciliationId! }, include: { paymentTransaction: true } });
    if (!rec) throw new NotFoundError("Reconciliation");
    if ((rec.status !== "exception" && rec.status !== "mismatched") || rec.paymentTransaction.status !== "completed" || !(await isDepositHeldInSuspense(tx, rec.id))) {
      throw new ConflictError("This deposit is no longer held aside, so it can't be refunded.");
    }
    if (!rec.paymentTransaction.amount.equals(refund.amount)) throw new ConflictError("The deposit's amount no longer matches this refund.");
    reconciliationStatusBefore = rec.status;
    if (rec.investmentId) {
      internalRef = (await tx.investment.findUnique({ where: { id: rec.investmentId }, select: { internalRef: true } }))?.internalRef ?? null;
    }
    await tx.reconciliation.update({
      where: { id: rec.id },
      data: { status: "refunded", notes: appendNote(rec.notes, "Approved for a refund back to the sender. The deposit stays held aside until the bank accepts the transfer.") },
    });
  } else if (refund.source === "overpayment") {
    // Nothing about the investment or the deposit is changed: the investment is active and stays
    // exactly as it is. All that is checked is that the excess is still set aside and the bank has
    // not taken the deposit back; the unique index on active overpayment refunds stops a second one.
    const investment = await tx.investment.findUnique({ where: { id: refund.investmentId! } });
    if (!investment) throw new NotFoundError("Investment");
    const excess = await findOverpaymentExcess(tx, investment.id);
    if (!excess || !excess.equals(refund.amount)) throw new ConflictError("The overpayment on this investment has changed since the refund was raised and can't be refunded any more.");
    if (refund.reconciliationId) {
      const rec = await tx.reconciliation.findUnique({ where: { id: refund.reconciliationId } });
      if (rec?.status === "reversed_after_activation") throw new ConflictError("The bank has taken this investment's deposit back, so the excess can't be refunded.");
    }
    internalRef = investment.internalRef;
  } else {
    // Cancelling an investment that is in a pool changes the pool, so the pool's locks come first (pools/locks.ts).
    await lockInvestment(tx, refund.investmentId!);
    const investment = await tx.investment.findUnique({ where: { id: refund.investmentId! } });
    if (!investment) throw new NotFoundError("Investment");
    if (!FUNDED_BEFORE_ACTIVATION.includes(investment.status) || !investment.amountReceived || !investment.amountReceived.equals(refund.amount)) {
      throw new ConflictError("This investment has changed since the refund was raised and can't be refunded any more.");
    }
    investmentStatusBefore = investment.status;
    internalRef = investment.internalRef;
    // Guarded: an activation approved in the same instant can't also win. Moving the investment out
    // of its funded states is what stops an activation, or anything else, using this money.
    const moved = await transitionInvestment(tx, {
      investmentId: investment.id,
      from: FUNDED_BEFORE_ACTIVATION,
      to: "cancelled",
      type: "cancelled_by_refund",
      actor: await approvalDeciderActor(tx, ctx.requestId),
      metadata: { refundId: refund.id, amount: refund.amount.toFixed(2) },
    });
    if (!moved.changed) throw new ConflictError("This investment has changed since the refund was raised and can't be refunded any more.");

    if (refund.reconciliationId) {
      const rec = await tx.reconciliation.findUnique({ where: { id: refund.reconciliationId } });
      if (rec) {
        reconciliationStatusBefore = rec.status;
        await tx.reconciliation.update({
          where: { id: rec.id },
          data: { status: "refunded", notes: appendNote(rec.notes, `Approved for a refund: investment ${investment.internalRef} is being cancelled and its payment returned.`) },
        });
      }
    }
  }

  const payment = await createOutboundPaymentInTx(tx, {
    amount: refund.amount,
    currency: refund.currency,
    settlesType: "refund",
    settlesId: refund.id,
    internalRef,
    destination: {
      beneficiary: toBeneficiary(destination),
      reference: internalRef ? `${BRAND.name} ${refund.source === "overpayment" ? "overpayment refund" : "refund"} ${internalRef}` : `${BRAND.name} refund`,
    } satisfies OutboundDestination,
  });

  await tx.refund.update({
    where: { id: refund.id },
    data: { paymentTransactionId: payment.id, investmentStatusBefore, reconciliationStatusBefore, updatedAt: new Date() },
  });

  await auditLog(tx, {
    actor: (await tx.approvalDecision.findFirst({ where: { approvalRequestId: ctx.requestId, decision: "approved" }, orderBy: { createdAt: "desc" } }))?.decidedBy ?? refund.requestedBy,
    action: "refund_approved",
    entity: "refund",
    entityId: refund.id,
    details: { approvalRequestId: ctx.requestId, amount: refund.amount.toFixed(2), paymentTransactionId: payment.id },
  });
}

function appendNote(existing: string | null, addition: string): string {
  return existing ? `${existing}\n\n${addition}` : addition;
}

registerApprovalAction({
  entityType: "refund",
  action: "send",
  movesMoney: true,
  summary:
    "Returns money that isn't part of an investment — a deposit held aside, an investor's funded payment before activation, or the amount an investor paid over their agreed investment — to the account it belongs to, by an outgoing bank transfer. Nothing is sent until this is approved.",
  raiserRoles: PAYMENTS_ADMIN_ROLES,
  approverRoles: REFUND_APPROVER_ROLES,
  computeFingerprint: computeRefundFingerprint,
  describe: (entityId, _payload, opts) => describeRefund(entityId, opts?.reveal),
  redactPayload: redactRefundPayload,
  resolveSubjects: resolveRefundSubjects,
  raiseNotificationType: "payments.refund_awaiting_approval",
  execute: executeRefundApproval,
  // Raising a refund changes nothing else (the investment and the deposit are only touched when it
  // is approved), so withdrawing it just cancels the refund and frees the money for another one.
  onWithdrawn: async (tx, ctx) => {
    await tx.refund.updateMany({ where: { id: ctx.entityId, status: "pending_approval" }, data: { status: "cancelled", updatedAt: new Date() } });
  },
});

// ==========================================================
// What happens as the transfer progresses (called by payments/outbound.ts)
// ==========================================================

async function notifyPaymentsAdmins(tx: Prisma.TransactionClient, refundId: string): Promise<string[]> {
  const recipients = await getPaymentsAdminRecipientUserIds(tx);
  return (await notifyMany(tx, { type: "payments.refund_failed", userIds: recipients, payload: { refundId } })).notificationIds;
}

/** The two balanced pairs a refund's postings are made of. `reverse` swaps every direction. */
function principalPostings(refund: Refund, reverse: boolean) {
  const dr = reverse ? "credit" : "debit";
  const cr = reverse ? "debit" : "credit";
  if (refund.source === "investment") {
    // The mirror of deposit_received: the cash the investor's pending_deposit holds leaves, and the
    // principal it backed stops being owed.
    return [
      { ownerType: "investor" as const, ownerId: refund.investorId!, accountType: "principal" as const, direction: dr as "debit" | "credit", amount: refund.amount },
      { ownerType: "investor" as const, ownerId: refund.investorId!, accountType: "pending_deposit" as const, direction: cr as "debit" | "credit", amount: refund.amount },
    ];
  }
  // The exact opposite of the suspense hold the deposit — or, for an overpayment, its excess — was
  // given. For an overpayment this is the whole refund: the investor's own accounts were already
  // settled at activation, so nothing of theirs moves.
  return [
    { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment" as const, direction: dr as "debit" | "credit", amount: refund.amount },
    { ownerType: "platform" as const, ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense" as const, direction: cr as "debit" | "credit", amount: refund.amount },
  ];
}

async function sourceReference(tx: Prisma.TransactionClient, refund: Refund): Promise<string | undefined> {
  if (!refund.investmentId) return undefined;
  return (await tx.investment.findUnique({ where: { id: refund.investmentId }, select: { internalRef: true } }))?.internalRef;
}

registerOutboundSettlement("refund", {
  /** Paid by hand: the refund must still be waiting to be sent (its destination was frozen when it was raised). */
  async checkManual(tx, payment) {
    const refund = await tx.refund.findUnique({ where: { id: payment.settlesId! }, select: { status: true } });
    if (!refund || !(["queued", "failed"] as string[]).includes(refund.status)) return { ok: false as const, reason: "This refund is no longer waiting to be paid." };
    return { ok: true as const };
  },

  async onAccepted(tx, payment, transfer: AirwallexTransfer, ctx) {
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: payment.settlesId! } });
    const moved = await tx.refund.updateMany({ where: { id: refund.id, status: { in: ["queued", "failed"] } }, data: { status: "sent", updatedAt: new Date() } });
    if (moved.count === 0) throw new ConflictError("This refund is no longer waiting to be sent, so its transfer could not be recorded.");

    const attempt = attemptOf(payment.requestId);
    const reference = await sourceReference(tx, refund);
    const where =
      refund.source === "investment"
        ? `investor's funded payment for investment ${reference ?? ""}`.trim()
        : refund.source === "overpayment"
          ? `the amount paid over the agreed amount for investment ${reference ?? ""}`.trim()
          : "a deposit that was held aside";

    // The approval itself posts nothing (it only queues the transfer), so this is the booking of the approved refund: the people who raised
    // and approved it are its maker and checker. The bank fee and a return below are the bank's doing and stay the system's.
    await postTransaction(tx, {
      idempotencyKey: `refund_sent:${refund.id}:${attempt}`,
      type: "refund_sent",
      ...(refund.approvalRequestId ? await approvalLedgerActors(tx, refund.approvalRequestId) : {}),
      sourceType: "refund",
      sourceId: refund.id,
      reference,
      remarks: `Refund of ${usd(refund.amount)} sent back out: ${where}, cleared from the books now that the bank has accepted the transfer.`,
      postings: principalPostings(refund, false),
    });

    // The fee is the company's own cost and is posted on its own — the refund above is the full amount.
    const fee = transfer.feeAmount;
    if (fee && fee.gt(0) && (transfer.feeCurrency ?? PLATFORM_CURRENCY) === PLATFORM_CURRENCY) {
      await postTransaction(tx, {
        idempotencyKey: `${BANK_FEE_TRANSACTION_TYPE}:refund:${refund.id}:${attempt}`,
        type: BANK_FEE_TRANSACTION_TYPE,
        sourceType: "refund",
        sourceId: refund.id,
        reference,
        remarks: `Bank fee of ${usd(fee)} charged by ${ctx?.via === "manual" ? "the bank" : "Airwallex"} for sending a refund. ${BRAND.Company} pays it; the recipient still receives the full ${usd(refund.amount)}.`,
        postings: bankFeePostings(fee),
      });
    }

    if (!refund.investorId) return [];
    const investor = await tx.investorProfile.findUniqueOrThrow({ where: { id: refund.investorId } });
    return (await notify(tx, { type: "investment.refund_sent", userId: investor.userId, payload: { refundId: refund.id, investmentId: refund.investmentId } })).notificationIds;
  },

  async onCompleted(tx, payment) {
    await tx.refund.updateMany({ where: { id: payment.settlesId!, status: "sent" }, data: { status: "completed", updatedAt: new Date() } });
    return [];
  },

  async onFailed(tx, payment) {
    const moved = await tx.refund.updateMany({ where: { id: payment.settlesId!, status: "queued" }, data: { status: "failed", updatedAt: new Date() } });
    return moved.count > 0 ? notifyPaymentsAdmins(tx, payment.settlesId!) : [];
  },

  async onReturned(tx, payment) {
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: payment.settlesId! } });
    // recordFailed has already given the payment its next request id, so the attempt that was
    // accepted is the one before it.
    const attempt = attemptOf(payment.requestId) - 1;
    await postTransaction(tx, {
      idempotencyKey: `refund_returned:${refund.id}:${attempt}`,
      type: "refund_returned",
      sourceType: "refund",
      sourceId: refund.id,
      reference: await sourceReference(tx, refund),
      remarks: `The bank did not deliver the refund of ${usd(refund.amount)}, so the money is back with ${BRAND.company} and the earlier entry is reversed. The bank fee already charged is not reversed.`,
      postings: principalPostings(refund, true),
    });
    await tx.refund.updateMany({ where: { id: refund.id, status: "sent" }, data: { status: "failed", updatedAt: new Date() } });
    return notifyPaymentsAdmins(tx, refund.id);
  },

  /** The bank reported the refund delivered, then took it back (a return, sometimes weeks later).
   * Everything the acceptance wrote is undone in this transaction - the ledger entry, the investment
   * and the deposit's status - and the refund ends as `returned`, which is not "active", so a new
   * refund can be raised once the recipient's details are right. The bank fee already charged stays.
   * Guarded on the refund's own status, so a repeat does nothing. */
  async onReturnedAfterCompletion(tx, payment) {
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: payment.settlesId! } });
    const moved = await tx.refund.updateMany({ where: { id: refund.id, status: { in: ["sent", "completed"] } }, data: { status: "returned", updatedAt: new Date() } });
    if (moved.count === 0) return [];

    await postTransaction(tx, {
      idempotencyKey: `refund_returned:${refund.id}:${attemptOf(payment.requestId)}`,
      type: "refund_returned",
      sourceType: "refund",
      sourceId: refund.id,
      reference: await sourceReference(tx, refund),
      remarks: `The bank returned the refund of ${usd(refund.amount)} after reporting it delivered, so the money is back with ${BRAND.company} and the earlier entry is reversed. The bank fee already charged is not reversed.`,
      postings: principalPostings(refund, true),
    });
    await restoreSourceAfterRefundEnded(tx, refund, {
      eventType: "refund_returned",
      actor: SYSTEM_EVENT_ACTOR,
      reconciliationNote: "The bank returned the refund after reporting it delivered. The deposit is held aside again and can be refunded once the recipient's details are right.",
    });
    await auditLog(tx, { actor: SYSTEM_ACTOR_ID, action: "refund_returned", entity: "refund", entityId: refund.id, details: { paymentTransactionId: payment.id, amount: refund.amount.toFixed(2) } });
    const recipients = await getPaymentsAdminRecipientUserIds(tx);
    const adminNotices = (await notifyMany(tx, { type: "payments.refund_returned", userIds: recipients, payload: { refundId: refund.id } })).notificationIds;
    // The investor is told too, when the money was theirs (a deposit refunded to its sender has no investor).
    if (!refund.investorId) return adminNotices;
    const investor = await tx.investorProfile.findUniqueOrThrow({ where: { id: refund.investorId }, select: { userId: true } });
    return [...adminNotices, ...(await notifyInvestorOfReturnedTransfer(tx, { settlesType: "refund", investorUserId: investor.userId, investmentId: refund.investmentId }))];
  },
});

// ==========================================================
// Retry and cancel a failed refund
// ==========================================================

/** Puts the investment and the deposit's reconciliation back as they were before the refund was
 * approved, so the money can be refunded properly or matched instead. Shared by cancelling a failed
 * refund and by a refund the bank returned; both only move what is still as the refund left it. */
async function restoreSourceAfterRefundEnded(
  tx: Prisma.TransactionClient,
  refund: Refund,
  opts: { eventType: "refund_cancelled" | "refund_returned"; actor: ReturnType<typeof adminEventActor>; reconciliationNote: string },
): Promise<void> {
  if (refund.investmentId && refund.investmentStatusBefore) {
    await transitionInvestment(tx, {
      investmentId: refund.investmentId,
      from: ["cancelled"],
      to: refund.investmentStatusBefore,
      type: opts.eventType,
      actor: opts.actor,
      metadata: { refundId: refund.id },
    });
  }
  if (refund.reconciliationId && refund.reconciliationStatusBefore) {
    const rec = await tx.reconciliation.findUnique({ where: { id: refund.reconciliationId } });
    if (rec && rec.status === "refunded") {
      await tx.reconciliation.update({
        where: { id: rec.id },
        data: { status: refund.reconciliationStatusBefore, notes: appendNote(rec.notes, opts.reconciliationNote) },
      });
    }
  }
}

export async function retryRefund(adminId: string, refundId: string, meta: { ip?: string | null } = {}) {
  await settleRejectedRefunds();
  const refund = await prisma.refund.findUnique({ where: { id: refundId } });
  if (!refund) throw new NotFoundError("Refund");
  if (refund.status !== "failed" || !refund.paymentTransactionId) throw new ConflictError("Only a refund that has failed can be retried.");

  await prisma.$transaction(async (tx) => {
    const moved = await tx.refund.updateMany({ where: { id: refundId, status: "failed" }, data: { status: "queued", updatedAt: new Date() } });
    if (moved.count === 0) throw new ConflictError("Only a refund that has failed can be retried.");
    await auditLog(tx, { actor: adminId, action: "refund_retried", entity: "refund", entityId: refundId, details: { paymentTransactionId: refund.paymentTransactionId }, ip: meta.ip ?? undefined });
  });

  try {
    await retryOutboundPayment(refund.paymentTransactionId);
  } catch (err) {
    // The payment wasn't in a state to retry after all: put the refund back as it was.
    await prisma.refund.updateMany({ where: { id: refundId, status: "queued" }, data: { status: "failed", updatedAt: new Date() } });
    throw err;
  }
  return getRefund(refundId);
}

/** Abandons a failed refund: nothing was sent, so the deposit / investment goes back to how it was
 * and the money can be refunded properly (or matched) instead. */
export async function cancelRefund(adminId: string, refundId: string, input: CancelRefundInput, meta: { ip?: string | null } = {}) {
  await prisma.$transaction(async (tx) => {
    const refund = await tx.refund.findUnique({ where: { id: refundId } });
    if (!refund) throw new NotFoundError("Refund");
    const payment = refund.paymentTransactionId ? await tx.paymentTransaction.findUnique({ where: { id: refund.paymentTransactionId } }) : null;
    // Both must be failed: a payment that is pending (being retried) or submitted (the bank has
    // it) is never abandoned from here.
    if (refund.status !== "failed" || !payment || payment.status !== "failed") throw new ConflictError("Only a refund that has failed can be cancelled.");

    const moved = await tx.refund.updateMany({ where: { id: refundId, status: "failed" }, data: { status: "cancelled", updatedAt: new Date() } });
    if (moved.count === 0) throw new ConflictError("Only a refund that has failed can be cancelled.");

    await restoreSourceAfterRefundEnded(tx, refund, {
      eventType: "refund_cancelled",
      actor: adminEventActor(adminId),
      reconciliationNote: "The refund was cancelled after it failed. Nothing was sent; the deposit is held aside again.",
    });
    await auditLog(tx, { actor: adminId, action: "refund_cancelled", entity: "refund", entityId: refundId, details: { reason: input.reason, paymentTransactionId: payment.id }, ip: meta.ip ?? undefined });
  });
  return getRefund(refundId);
}

// ==========================================================
// Reads
// ==========================================================

type RefundRow = Refund & {
  paymentTransaction: PaymentTransaction | null;
  investment: { internalRef: string } | null;
  investor: { fullName: string; investorRfid: string | null } | null;
};

const REFUND_INCLUDE = {
  paymentTransaction: true,
  investment: { select: { internalRef: true } },
  investor: { select: { fullName: true, investorRfid: true } },
} satisfies Prisma.RefundInclude;

function statusText(row: RefundRow): string {
  switch (row.status) {
    case "pending_approval":
      return "Waiting for an administrator to approve it. Nothing has been sent.";
    case "rejected":
      return "Rejected. Nothing was sent and the money is where it was.";
    case "queued":
      return row.paymentTransaction?.failureReason ? "Approved. The last attempt to send it could not be confirmed; it is being tried again." : "Approved. It is being sent to the bank.";
    case "failed":
      return "It could not be sent. An administrator needs to retry it or cancel it.";
    case "sent":
      return "Sent to the bank and waiting for it to arrive.";
    case "completed":
      return "Completed. The bank has confirmed the payment.";
    case "returned":
      return `The bank returned this refund after reporting it delivered. The money is back with ${BRAND.company} and everything is as it was before the refund; it can be raised again once the recipient's details are right.`;
    case "cancelled":
      return row.paymentTransactionId
        ? "Cancelled after it failed. Nothing was sent, and the money is held as it was before."
        : "Withdrawn by the person who raised it. Nothing was sent and the money is where it was.";
  }
}

async function shapeRefunds(rows: RefundRow[], reveal = false) {
  const approvalIds = rows.map((r) => r.approvalRequestId).filter((id): id is string => Boolean(id));
  const approvals = approvalIds.length ? await prisma.approvalRequest.findMany({ where: { id: { in: approvalIds } }, select: { id: true, status: true, checker: true, decidedAt: true } }) : [];
  const approvalById = new Map(approvals.map((a) => [a.id, a]));
  const actors = await resolveActors(prisma, [...rows.map((r) => r.requestedBy), ...approvals.map((a) => a.checker)]);
  const currentTimes = await currentChangeTimes(prisma, rows.map((r) => asDestination(r.destination)));
  const manualViews = await manualViewsFor(rows.map((r) => r.paymentTransaction));

  return rows.map((row) => {
    const payment = row.paymentTransaction;
    const approval = row.approvalRequestId ? approvalById.get(row.approvalRequestId) : undefined;
    const failed = payment && (payment.status === "failed" || (payment.status === "pending" && payment.failureReason)) ? payment : null;
    const canAct = row.status === "failed" && payment?.status === "failed";
    return {
      id: row.id,
      status: row.status,
      statusText: statusText(row),
      sourceType: row.source,
      reconciliationId: row.reconciliationId,
      investmentId: row.investmentId,
      investmentRef: row.investment?.internalRef ?? null,
      investorId: row.investorId,
      investorName: row.investor?.fullName ?? null,
      investorRfid: row.investor?.investorRfid ?? null,
      amount: row.amount.toFixed(2),
      currency: row.currency,
      reason: row.reason,
      requestedBy: actorOf(row.requestedBy, actors)!,
      createdAt: row.createdAt.toISOString(),
      approvalRequestId: row.approvalRequestId,
      approval: approval ? { status: approval.status, decidedBy: actorOf(approval.checker, actors), decidedAt: approval.decidedAt ? approval.decidedAt.toISOString() : null } : null,
      destination: destinationForRead(asDestination(row.destination), { reveal }),
      bankDetailsChange: changeFor(row, currentTimes),
      payment: payment
        ? {
            id: payment.id,
            ...(manualViews.get(payment.id) ?? NO_PAYMENT_VIEW),
            status: payment.status as "pending" | "submitted" | "completed" | "failed",
            airwallexTransferId: payment.airwallexRef,
            bankFee: payment.fees ? payment.fees.toFixed(2) : null,
            attempts: payment.sendAttempts,
            submittedAt: payment.submittedAt ? payment.submittedAt.toISOString() : null,
            completedAt: payment.completedAt ? payment.completedAt.toISOString() : null,
          }
        : null,
      failure: failed ? { reason: failed.failureReason!, at: failed.failedAt ? failed.failedAt.toISOString() : null } : null,
      actions: { canRetry: canAct, canCancel: canAct },
    };
  });
}

/** Refunds a person has to deal with: every failed one, and every returned one (the bank sent the money
 * back) whose deposit, investment or excess has no newer refund in force since — raising it again ends
 * the attention it needs. A pending refund whose approval was rejected is not in force (it is marked
 * rejected lazily), so it is not counted as a newer refund either. */
async function refundIdsNeedingAttention(): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM refunds r
    WHERE r.status = 'failed'
       OR (r.status = 'returned' AND NOT EXISTS (
         SELECT 1 FROM refunds n
         WHERE n.id <> r.id AND n.source = r.source AND n.created_at > r.created_at
           AND n.status NOT IN ('rejected', 'cancelled', 'returned')
           AND NOT (n.status = 'pending_approval' AND n.approval_request_id IN (SELECT id FROM approval_requests WHERE status = 'rejected'))
           AND (CASE WHEN r.source = 'reconciliation' THEN n.reconciliation_id = r.reconciliation_id ELSE n.investment_id = r.investment_id END)
       ))
  `;
  return rows.map((r) => r.id);
}

type RefundFilter = Pick<ListRefundsQueryInput, "status" | "sourceType" | "investmentId" | "reconciliationId" | "rfid" | "needsAttention">;

/** The one definition of what each filter of the refunds list means - the list and the dashboard's count both use it. */
export async function buildRefundsWhere(query: RefundFilter): Promise<Prisma.RefundWhereInput> {
  const attentionIds = query.needsAttention ? await refundIdsNeedingAttention() : null;
  return {
    status: query.status,
    source: query.sourceType,
    investmentId: query.investmentId,
    reconciliationId: query.reconciliationId,
    // An RFID that can't exist (wrong shape) or belongs to nobody simply matches nothing.
    ...(query.rfid !== undefined ? { investor: { is: { investorRfid: normalizeRfidFilter(query.rfid) ?? "no-such-rfid" } } } : {}),
    ...(attentionIds ? { id: { in: attentionIds } } : {}),
  };
}

export async function countRefundsNeedingAttention(): Promise<number> {
  return prisma.refund.count({ where: await buildRefundsWhere({ needsAttention: "true" }) });
}

export async function listRefunds(query: ListRefundsQueryInput) {
  await settleRejectedRefunds();
  const where = await buildRefundsWhere(query);
  const [rows, total] = await Promise.all([
    prisma.refund.findMany({ where, include: REFUND_INCLUDE, orderBy: { createdAt: "desc" }, skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.refund.count({ where }),
  ]);
  return { refunds: await shapeRefunds(rows), total, page: query.page, pageSize: query.pageSize };
}

/** `viewer` (the single detail only) lets someone who can decide the refund's approval, or raised it, read the
 * whole account number of an account an admin typed in; without it, or for anyone else, it stays masked. */
export async function getRefund(id: string, viewer?: { id: string; roles: string[] }) {
  await settleRejectedRefunds();
  const row = await prisma.refund.findUnique({ where: { id }, include: REFUND_INCLUDE });
  if (!row) throw new NotFoundError("Refund");
  const reveal = Boolean(viewer && row.approvalRequestId && (await viewerCanDecideOrRaised(viewer.id, viewer.roles, row.approvalRequestId)));
  return { refund: (await shapeRefunds([row], reveal))[0] };
}
