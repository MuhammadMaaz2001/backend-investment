import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import type { Investment, PaymentTransaction, Reconciliation, ReconciliationUnmatchedReason } from "../generated/prisma/client";
import { BadRequestError, ConflictError, NotFoundError } from "../errors/AppError";
import { postTransaction } from "../ledger/service";
import { approvalLedgerActors } from "../ledger/approvalActors";
import { BANK_FEE_TRANSACTION_TYPE, bankFeePostings } from "../ledger/bankFee";
import { ensurePendingFunding, looksLikeOurReference } from "../investments/service";
import { SYSTEM_EVENT_ACTOR, adminEventActor } from "../investments/events";
import { recordFundsReceivedInTx, applyShortfallTopUpInTx, ACTIVATION_APPROVER_ROLES } from "../investments/activation";
import {
  registerApprovalAction,
  type ApprovalDb,
  type ApprovalExecutionContext,
  type ApprovalExecutionResult,
  type ApprovalSubject,
  type ApprovalSubjectEntry,
} from "../approvals/registry";
import { raiseApprovalRequestInTx, runAfterCommit } from "../approvals/service";
import { notify, notifyMany, enqueueDispatch } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import { auditLog } from "../lib/auditLog";
import { handleTransferEvent, isTransferEvent } from "./outbound";
import { PRE_ACTIVATION_FUNDED_STATUS_SET, appendNote, detachDepositFromInvestment, lockInvestment } from "./detach";
import { isDepositHeldInSuspense } from "./suspense";
import { actorOf, resolveActors, type ActorRef } from "../lib/actors";
import "./unmatch";
import { activeRefundSummaries, type ActiveRefundSummary } from "../refunds/summary";
import {
  PAYMENTS_ADMIN_ROLES,
  PLATFORM_CURRENCY,
  PLATFORM_LEDGER_OWNER_ID,
  RECONCILIATION_MIN_AMOUNT_RATIO,
  REFUND_IN_PROGRESS_STATUSES,
  SYSTEM_ACTOR_ID,
} from "../config/constants";
import type { RawAirwallexEvent } from "./schema";
import type { ListReconciliationsQueryInput } from "./schema";
import { BRAND } from "../config/brand";

/**
 * Slice 3, 6.7 "Airwallex inbound" — see CLAUDE.md's payments-webhook entry for the full design
 * writeup (matching rules, every unmatched case, the admin resolution path). This file is
 * everything downstream of signature verification (routes.ts/controller.ts's job) — parsing,
 * matching, idempotent processing, and the admin resolution endpoint.
 */

// ==========================================================
// Normalization — the two deposit-related event names Airwallex actually fires for a Global
// Account deposit, confirmed live against the real sandbox (captured via a temporary echo
// server + ngrok, before any of this code was written — see CLAUDE.md):
//
//   deposit.settled:      { id: "<dep>_deposit.settled", name: "deposit.settled", data: {
//                            id, amount, currency, fee: {amount, currency}, payer: {name},
//                            reference, status: "SETTLED", global_account_id, ... } }
//   balance.ga.top_up:    { id: "<opaque-uuid>", name: "balance.ga.top_up", data: {
//                            amount, ccy, reference, transaction_reference: {
//                              deposit_id, global_account_id, payer_name, payer_bank_name }, ... } }
//
// Both carry the SAME underlying deposit id and the SAME `reference` value at `data.reference`
// (confirmed live, byte-identical across both events for one simulated deposit) — the whole
// reason "key idempotency on the deposit id, not the outer event id" matters: two DIFFERENT
// event names/ids describe the SAME money. Order between the two is not guaranteed (observed
// deposit.settled first in testing, ~5.7s ahead of balance.ga.top_up, but nothing in either
// payload promises that ordering) — ingestDeposit below is written to be correct regardless of
// which one arrives first, or if only one of the two ever arrives.
//
// balance.ga.top_up carries no `fee` field at all, so whichever event creates the
// payment_transactions row may not know the fee. ingestDeposit therefore records the fee from
// whichever event carries it, once (a guarded write: the first fee recorded is the one that
// stands), and posts it to the ledger as the company's own bank fee - see postDepositFee.
// ==========================================================

export interface NormalizedDeposit {
  depositId: string;
  amount: Prisma.Decimal;
  currency: string;
  fee: Prisma.Decimal | null;
  reference: string | null;
  payerName: string | null;
  // The only other sender-side detail either real event ever carries (balance.ga.top_up only —
  // confirmed live, see this module's header comment); deposit.settled's data.payer carries no
  // bank detail at all, never an account number, IBAN or country. See payment_transactions.
  // payer_details's schema comment.
  payerBankName: string | null;
  eventName: string;
}

function asString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export function normalizeDepositEvent(eventName: string, data: Record<string, unknown>): NormalizedDeposit | null {
  if (eventName === "deposit.settled") {
    // Defensive — the event name itself implies SETTLED, but don't assume Airwallex will never
    // fire this event name with a different status value in `data`.
    if (data.status !== "SETTLED") return null;
    if (data.id == null || data.amount == null || data.currency == null) return null;
    const fee = data.fee as { amount?: unknown } | undefined;
    return {
      depositId: String(data.id),
      amount: new Prisma.Decimal(String(data.amount)),
      currency: String(data.currency),
      fee: fee?.amount != null ? new Prisma.Decimal(String(fee.amount)) : null,
      reference: asString(data.reference),
      payerName: asString((data.payer as { name?: unknown } | undefined)?.name),
      payerBankName: null,
      eventName,
    };
  }

  if (eventName === "balance.ga.top_up") {
    const txRef = data.transaction_reference as { deposit_id?: unknown; payer_name?: unknown; payer_bank_name?: unknown } | undefined;
    if (txRef?.deposit_id == null || data.amount == null || data.ccy == null) return null;
    return {
      depositId: String(txRef.deposit_id),
      amount: new Prisma.Decimal(String(data.amount)),
      currency: String(data.ccy),
      fee: null,
      reference: asString(data.reference),
      payerName: asString(txRef.payer_name),
      payerBankName: asString(txRef.payer_bank_name),
      eventName,
    };
  }

  return null; // every other event type this subscription is configured for — not handled here
}

// ==========================================================
// Matching — the 7 unmatched cases (6 from the task + currency_mismatch, a defensive addition;
// see the ReconciliationUnmatchedReason schema comment), evaluated in a fixed order so a
// reference that fails at an earlier check never masquerades as a later, less-specific one.
// ==========================================================

const AWAITING_FUNDS_STATUSES = new Set(["docs_signed", "pending_funding"]);
// What an admin may manually match a held deposit to: an investment waiting for its first payment, or
// one short of its agreed amount (the deposit then tops it up, exactly as an automatic match would).
const MANUALLY_MATCHABLE_STATUSES = new Set(["docs_signed", "pending_funding", "funding_shortfall"]);

export type MatchOutcome =
  | { outcome: "matched"; investment: Investment }
  // A further deposit on an investment already `funding_shortfall` — see CLAUDE.md's
  // shortfall-top-up entry. Distinct from "matched" because it goes through a different apply
  // path (applyTopUp, not applyMatch) — the investment is not newly funded, it's topping up.
  | { outcome: "topped_up"; investment: Investment }
  | { outcome: "unmatched"; reason: ReconciliationUnmatchedReason; investment: Investment | null };

type Db = Prisma.TransactionClient;

export async function classifyAndMatch(tx: Db, reference: string | null, amount: Prisma.Decimal, currency: string): Promise<MatchOutcome> {
  const trimmed = reference?.trim();
  if (!trimmed) {
    return { outcome: "unmatched", reason: "no_reference", investment: null };
  }
  if (!looksLikeOurReference(trimmed)) {
    // Covers both a genuinely foreign reference AND the sandbox's own literal "test" default
    // for a deposit with no reference typed at all (confirmed live — see CLAUDE.md) — a
    // reference being PRESENT does not mean it is ours.
    return { outcome: "unmatched", reason: "reference_not_ours", investment: null };
  }

  const found = await tx.investment.findUnique({ where: { internalRef: trimmed }, select: { id: true } });
  if (!found) {
    return { outcome: "unmatched", reason: "unknown_reference", investment: null };
  }

  // Everything below is decided against the investment as it is under its lock, and the lock is held
  // until this deposit's whole transaction commits - so a second deposit for the same investment, or
  // a refund being raised, waits here and then sees this deposit's outcome rather than racing it.
  const investment = await lockInvestment(tx, found.id);

  if (currency !== investment.currency) {
    return { outcome: "unmatched", reason: "currency_mismatch", investment };
  }

  // A top-up - pending_approval and active (and every other status besides funding_shortfall)
  // stay exactly as they were: the else-if below still turns them into investment_already_funded.
  if (investment.status === "funding_shortfall") {
    const activeRefund = await tx.refund.findFirst({
      where: { investmentId: investment.id, source: "investment", status: { in: REFUND_IN_PROGRESS_STATUSES } },
      select: { id: true },
    });
    if (activeRefund) {
      return { outcome: "unmatched", reason: "refund_in_progress", investment };
    }
    return { outcome: "topped_up", investment };
  }

  if (!AWAITING_FUNDS_STATUSES.has(investment.status)) {
    const reason: ReconciliationUnmatchedReason = investment.status === "draft" ? "investment_wrong_status" : "investment_already_funded";
    return { outcome: "unmatched", reason, investment };
  }

  const minPlausible = investment.principal.mul(RECONCILIATION_MIN_AMOUNT_RATIO);
  if (amount.lt(minPlausible)) {
    return { outcome: "unmatched", reason: "amount_far_off", investment };
  }

  return { outcome: "matched", investment };
}

function describeUnmatchedReason(
  reason: ReconciliationUnmatchedReason,
  deposit: NormalizedDeposit,
  investment: Investment | null,
): string {
  switch (reason) {
    case "no_reference":
      return `Deposit ${deposit.depositId} arrived with no reference — cannot be matched automatically.`;
    case "reference_not_ours":
      return `Deposit ${deposit.depositId}'s reference ("${deposit.reference}") does not match our BX-<number> format.`;
    case "unknown_reference":
      return `Deposit ${deposit.depositId}'s reference ("${deposit.reference}") looks like ours but no investment has this internal reference.`;
    case "currency_mismatch":
      return `Deposit ${deposit.depositId} (${deposit.currency}) does not match investment ${investment?.internalRef}'s currency (${investment?.currency}).`;
    case "amount_far_off":
      return `Deposit ${deposit.depositId}'s amount ($${deposit.amount.toFixed(2)}) is far below investment ${investment?.internalRef}'s committed principal ($${investment?.principal.toFixed(2)}) for a confident automatic match.`;
    case "investment_wrong_status":
      return `Investment ${investment?.internalRef} isn't currently awaiting funds, so this deposit couldn't be matched to it automatically.`;
    case "investment_already_funded":
      return `Investment ${investment?.internalRef} already has a deposit recorded, so this one couldn't be matched to it automatically.`;
    case "refund_in_progress":
      return `Investment ${investment?.internalRef} already has a refund of its whole payment in progress, so this deposit cannot be applied as a top-up until that is resolved.`;
    case "unmatched_by_admin":
      return `Deposit ${deposit.depositId} was taken back off its investment by an administrator.`;
  }
}

// ==========================================================
// Ingestion - ONE transaction per delivery. Everything a deposit changes commits together or not at
// all: the payment_transactions row, its fee and payer details, the reconciliation, the funds-received
// (or top-up) posting with the investment's amount and status and any activation approval, the
// suspense hold of an unmatched deposit, and the deposit fee. A failure anywhere rolls the lot back, so
// a reconciliation can never say "matched" without its posting, and money can never arrive without a
// record of where it went. Notifications are written in the same transaction and dispatched only after
// it commits.
//
// The webhook event row is the one thing deliberately written OUTSIDE it (processWebhookEvent): it is
// committed first, so a delivery that fails every time still leaves a trace, and it is marked failed
// after the rollback. A redelivery of the same event id runs this again unless the row already holds a
// finished outcome.
// ==========================================================

interface IngestResult {
  outcome: "processed" | "duplicate_ignored" | "unmatched";
  paymentTransactionId: string;
  notificationIds: string[];
}

// Deliberately NOT SWIFT vs. ACH/local from any signal in the payload — confirmed live (both
// the webhook payload and GET /api/v1/deposits/{id}) that Airwallex's sandbox exposes no
// rail/transfer-method field on a deposit at all, only a generic `type: "BANK_TRANSFER"`.
// Defaults to "wire_swift" — the company's investor base is predominantly cross-border (the
// platform's own reference SPVs span the UK, Pakistan, UAE and Kenya) and the $50k minimum
// investment is far more typical of an international wire than a domestic ACH transfer.
// Flagged as a judgment call in CLAUDE.md and the task report — revisit if a real production
// payload (or a richer Airwallex API version) ever exposes the actual rail.
const DEFAULT_INBOUND_METHOD = "wire_swift" as const;

async function ensurePaymentTransaction(tx: Db, deposit: NormalizedDeposit): Promise<{ paymentTransaction: PaymentTransaction; justCreated: boolean }> {
  const created = await tx.paymentTransaction.createManyAndReturn({
    data: [
      {
        id: randomUUID(),
        direction: "inbound",
        method: DEFAULT_INBOUND_METHOD,
        airwallexRef: deposit.depositId,
        amount: deposit.amount,
        currency: deposit.currency,
        fees: deposit.fee ?? undefined,
        payerName: deposit.payerName ?? undefined,
        payerDetails: deposit.payerBankName ? { bankName: deposit.payerBankName } : undefined,
        payerReference: deposit.reference?.trim() || undefined,
        status: "completed",
        createdAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });

  if (created.length > 0) {
    return { paymentTransaction: created[0], justCreated: true };
  }

  // Lost the race (or this is a genuine retry) — the DB-level partial unique index on
  // (airwallex_ref) WHERE direction='inbound' is what actually enforces "exactly once", not
  // this lookup; this is just reading back whichever row won. When another transaction is still
  // inserting it, the insert above waits for that one to finish, so by here the row is committed.
  const existing = await tx.paymentTransaction.findFirstOrThrow({
    where: { airwallexRef: deposit.depositId, direction: "inbound" },
  });
  return { paymentTransaction: existing, justCreated: false };
}

async function postSuspenseHold(tx: Db, reconciliation: Reconciliation, deposit: NormalizedDeposit, reasonText: string): Promise<string[]> {
  await postTransaction(tx, {
    idempotencyKey: `deposit_held_in_suspense:${reconciliation.id}`,
    type: "deposit_held_in_suspense",
    sourceType: "reconciliation",
    sourceId: reconciliation.id,
    reference: deposit.reference ?? undefined,
    remarks: `Deposit ${deposit.depositId} ($${deposit.amount.toFixed(2)} ${deposit.currency}) held in suspense, unattributed: ${reasonText}`,
    postings: [
      { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense", direction: "debit", amount: deposit.amount },
      { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment", direction: "credit", amount: deposit.amount },
    ],
  });

  // Money is now sitting in suspense and no investor is waiting on it — nothing but this email
  // tells a finance admin it is there to be matched. Written with the hold, so the two exist
  // together or not at all.
  const recipients = await getPaymentsAdminRecipientUserIds(tx);
  const { notificationIds } = await notifyMany(tx, {
    type: "payments.deposit_unmatched",
    userIds: recipients,
    payload: { reconciliationId: reconciliation.id },
  });
  return notificationIds;
}

/** Applies a matched deposit to an investment still waiting for its first payment - the same
 * funds-received code (recordFundsReceivedInTx) an admin's manual match runs, so the ledger outcome
 * is identical by construction. The caller already holds the investment's row lock and has read it
 * under that lock, so the status checked here cannot change before this transaction ends. */
async function applyMatch(tx: Db, paymentTransaction: PaymentTransaction, investment: Investment, deposit: { amount: Prisma.Decimal; eventDescription: string }): Promise<string[]> {
  if (investment.status === "docs_signed") {
    await ensurePendingFunding(investment.id, tx, SYSTEM_EVENT_ACTOR, { via: "deposit_matched" });
  } else if (investment.status !== "pending_funding") {
    throw new ConflictError(
      `Investment ${investment.internalRef} isn't waiting for its first payment any more, so this deposit could not be applied to it.`,
    );
  }

  const funded = await recordFundsReceivedInTx(
    tx,
    SYSTEM_ACTOR_ID,
    ["system"],
    investment.id,
    deposit.amount.toFixed(2),
    { ip: null, userAgent: deposit.eventDescription },
    paymentTransaction.id,
  );

  await tx.paymentTransaction.update({
    where: { id: paymentTransaction.id },
    data: { internalRef: investment.internalRef, settlesType: "investment", settlesId: investment.id },
  });
  return funded.notificationIds;
}

/** Applies a further deposit to an investment already `funding_shortfall` (see CLAUDE.md's
 * shortfall-top-up entry). The row lock and the refund-in-progress check were both taken in this same
 * transaction (classifyAndMatch, then the caller), so a refund raised meanwhile either committed
 * before and was seen, or waits for this transaction. */
async function applyTopUp(tx: Db, paymentTransaction: PaymentTransaction, investment: Investment, deposit: NormalizedDeposit, eventDescription: string): Promise<string[]> {
  const topUp = await applyShortfallTopUpInTx(tx, SYSTEM_ACTOR_ID, ["system"], investment.id, deposit.amount.toFixed(2), paymentTransaction.id, {
    ip: null,
    userAgent: eventDescription,
  });
  await tx.paymentTransaction.update({
    where: { id: paymentTransaction.id },
    data: { internalRef: investment.internalRef, settlesType: "investment", settlesId: investment.id },
  });
  return topUp.notificationIds;
}

/**
 * The fee Airwallex itself charged for receiving a deposit, posted as the company's own bank fee
 * (ledger/bankFee.ts): `DR bricketx_bank_fee_expense / CR manual_adjustment`. It never touches the
 * investor's accounts - their principal is whatever arrived, and a short deposit is topped up
 * separately at activation (investments/activation.ts). The two are different money: this is a
 * charge Airwallex reports on top of the amount it credited (`balance.ga.top_up` credits exactly
 * the deposit's `amount`), while a shortfall is the difference between what the investor signed
 * for and that amount - an intermediary bank's deduction upstream, which Airwallex never sees.
 *
 * Sourced to the deposit's reconciliation, which exists for every deposit, matched or not, and
 * stays put if a held deposit is matched to an investment later. Exactly once: keyed on the
 * payment_transactions row (one per deposit, whichever of the two events created it), and the
 * amount is the one recorded on that row, so a repeat can never disagree with the first.
 * Only the platform currency is posted: the ledger is USD-only, and a fee in another currency
 * cannot be booked as dollars.
 */
async function postDepositFee(tx: Db, paymentTransaction: PaymentTransaction, reconciliation: Reconciliation, depositReference: string | null): Promise<void> {
  if (paymentTransaction.fees === null) return;
  const fee = paymentTransaction.fees.toDecimalPlaces(2);
  if (!fee.gt(0)) return;

  if (paymentTransaction.currency !== PLATFORM_CURRENCY) {
    console.warn(`[payments] a ${paymentTransaction.currency} deposit fee was not posted to the ledger, which is ${PLATFORM_CURRENCY} only (deposit ${paymentTransaction.airwallexRef})`);
    return;
  }

  await postTransaction(tx, {
    idempotencyKey: `${BANK_FEE_TRANSACTION_TYPE}:deposit:${paymentTransaction.id}`,
    type: BANK_FEE_TRANSACTION_TYPE,
    sourceType: "reconciliation",
    sourceId: reconciliation.id,
    reference: depositReference ?? undefined,
    remarks: `Airwallex charged a fee of $${fee.toFixed(2)} on an incoming deposit of $${paymentTransaction.amount.toFixed(2)}. ${BRAND.Company} bears it, so the investor's amount is unchanged.`,
    postings: bankFeePostings(fee),
  });
}

async function ingestDepositInTx(tx: Db, deposit: NormalizedDeposit): Promise<IngestResult> {
  const ensured = await ensurePaymentTransaction(tx, deposit);
  const { justCreated } = ensured;
  const notificationIds: string[] = [];

  // The deposit's own row lock comes before the investment's (lockInvestment) in every path that takes
  // both - a reversal, a manual match, this - so they can't wait on each other. Read back under it:
  // whether this deposit has already been applied is decided from that fresh row.
  await tx.$queryRaw`SELECT id FROM payment_transactions WHERE id = ${ensured.paymentTransaction.id}::uuid FOR UPDATE`;
  let paymentTransaction = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: ensured.paymentTransaction.id } });

  // The row may have been created by the event that has no fee (balance.ga.top_up), with the fee
  // arriving on its sibling. Record it now, once: the WHERE clause is the guard, so a fee already
  // recorded is never overwritten, and the re-read below is what every concurrent caller then
  // agrees on.
  if (deposit.fee !== null && paymentTransaction.fees === null) {
    await tx.paymentTransaction.updateMany({ where: { id: paymentTransaction.id, fees: null }, data: { fees: deposit.fee } });
    paymentTransaction = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: paymentTransaction.id } });
  }

  // What the payer typed, kept as its own field. Both real events carry it, so the row normally has
  // it from creation; this covers a row an older version created without it. Write-once, like the fee.
  const typedReference = deposit.reference?.trim();
  if (typedReference && paymentTransaction.payerReference === null) {
    await tx.paymentTransaction.updateMany({ where: { id: paymentTransaction.id, payerReference: null }, data: { payerReference: typedReference } });
    paymentTransaction = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: paymentTransaction.id } });
  }

  // Same guarded, write-once idiom as the fee above: balance.ga.top_up is the only event that
  // ever carries a bank name, and it may arrive after deposit.settled already created this row.
  // Never logged (see payment_transactions.payer_details's schema comment).
  if (deposit.payerBankName && paymentTransaction.payerDetails === null) {
    await tx.paymentTransaction.updateMany({
      where: { id: paymentTransaction.id, payerDetails: { equals: Prisma.DbNull } },
      data: { payerDetails: { bankName: deposit.payerBankName } },
    });
    paymentTransaction = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: paymentTransaction.id } });
  }

  // Reconciliation.paymentTransactionId is @unique — the same createManyAndReturn +
  // skipDuplicates idempotent-insert idiom as everywhere else in this codebase, so a concurrent
  // delivery for the SAME deposit can't create a second reconciliation row: the insert waits for the
  // other transaction and then reads back the winner instead of throwing on the conflict.
  let reconciliation = await tx.reconciliation.findUnique({ where: { paymentTransactionId: paymentTransaction.id } });

  if (!reconciliation) {
    const match = await classifyAndMatch(tx, deposit.reference, deposit.amount, deposit.currency);

    const data: Prisma.ReconciliationCreateManyInput =
      match.outcome === "matched" || match.outcome === "topped_up"
        ? {
            id: randomUUID(),
            paymentTransactionId: paymentTransaction.id,
            status: "matched",
            investmentId: match.investment.id,
            reconciledAt: new Date(),
          }
        : {
            id: randomUUID(),
            paymentTransactionId: paymentTransaction.id,
            status: match.investment ? "mismatched" : "exception",
            unmatchedReason: match.reason,
            investmentId: match.investment?.id ?? null,
            notes: describeUnmatchedReason(match.reason, deposit, match.investment),
          };

    const createdReconciliation = await tx.reconciliation.createManyAndReturn({ data: [data], skipDuplicates: true });
    if (createdReconciliation.length > 0) {
      reconciliation = createdReconciliation[0];
      if (match.outcome === "unmatched") {
        notificationIds.push(...(await postSuspenseHold(tx, reconciliation, deposit, describeUnmatchedReason(match.reason, deposit, match.investment))));
      }
    } else {
      // Lost the race — a concurrent delivery for this same deposit already created it.
      reconciliation = await tx.reconciliation.findUniqueOrThrow({ where: { paymentTransactionId: paymentTransaction.id } });
    }
  }

  // Posted for every deposit that carries a fee, matched or not: Airwallex charged it either way.
  // Independent of the investor's principal and of any shortfall handling below.
  await postDepositFee(tx, paymentTransaction, reconciliation, deposit.reference);

  // A deposit that already settles against an investment has been applied - its sibling event, or a
  // redelivery, must not apply it again (a short first deposit leaves the investment in
  // funding_shortfall, which would otherwise make the second event look like a top-up and count the
  // same money twice). The marker is reliable because it is only ever written in the same transaction
  // as the posting it describes.
  const alreadyApplied = paymentTransaction.settlesId !== null;

  if ((reconciliation.status === "matched" || reconciliation.status === "resolved") && !alreadyApplied) {
    const investment = await lockInvestment(tx, reconciliation.investmentId!);
    const eventDescription = `airwallex-webhook:${deposit.eventName}`;
    const applied =
      investment.status === "funding_shortfall"
        ? await applyTopUp(tx, paymentTransaction, investment, deposit, eventDescription)
        : await applyMatch(tx, paymentTransaction, investment, { amount: deposit.amount, eventDescription });
    notificationIds.push(...applied);
  }

  return {
    outcome: justCreated ? (reconciliation.status === "matched" || reconciliation.status === "resolved" ? "processed" : "unmatched") : "duplicate_ignored",
    paymentTransactionId: paymentTransaction.id,
    notificationIds,
  };
}

// ==========================================================
// Webhook event log + dispatch — see AirwallexWebhookEvent's schema doc comment.
//
// One row per Airwallex event id, committed BEFORE any processing so a delivery that fails every time
// still leaves a trace. A delivery runs the event unless the row already holds a finished outcome:
// "received" (logged, never finished) and "failed" (rolled back) are both run again, so Airwallex's own
// retry of a failed delivery is what completes it. The processing is one transaction (deposits and
// reversals) that also writes the finished outcome, so the outcome can never claim more than was done;
// on failure the transaction rolls back and a separate write marks the row failed. The failure is then
// rethrown, so Airwallex sees a non-200 and retries.
// ==========================================================

// A delivery's whole work is one transaction, so allow it more than Prisma's 5 second default.
const WEBHOOK_TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 } as const;

// Outcomes a redelivery of the same event id runs again; every other outcome is final.
const UNFINISHED_EVENT_OUTCOMES = ["received", "failed"];

function extractBestEffortDepositId(eventName: string, data: Record<string, unknown>): string | null {
  // deposit.reversed's exact payload shape has NOT been confirmed live against the sandbox the
  // way deposit.settled/balance.ga.top_up's were (see CLAUDE.md's payments-webhook entry) — this
  // assumes it follows deposit.settled's own `data.id` convention, since it's presumably the
  // same underlying deposit-lifecycle event family. Flagged in CLAUDE.md's deposit-reversal
  // entry; revisit if a real reversal payload is ever captured and it turns out to differ.
  if (eventName === "deposit.settled" || eventName === "deposit.reversed") return data.id != null ? String(data.id) : null;
  if (eventName === "balance.ga.top_up") {
    const txRef = data.transaction_reference as { deposit_id?: unknown } | undefined;
    return txRef?.deposit_id != null ? String(txRef.deposit_id) : null;
  }
  return null;
}

/** What a failed delivery's row records: the error's class and a message that carries no personal
 * data. A database error is reduced to its code - Prisma's own messages can quote the values being
 * written. Anything else keeps its first line, shortened. */
export function describeFailure(err: unknown): { errorClass: string; errorMessage: string } {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return { errorClass: "PrismaClientKnownRequestError", errorMessage: `Database error ${err.code}` };
  }
  if (err instanceof Error) {
    const errorClass = err.constructor.name || "Error";
    if (errorClass.startsWith("PrismaClient")) return { errorClass, errorMessage: "Database error" };
    return { errorClass, errorMessage: (err.message.split("\n")[0] ?? "").slice(0, 300) };
  }
  return { errorClass: "UnknownError", errorMessage: "Unknown error" };
}

function isUniqueConflict(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/** Writes the event's finished outcome. Only an unfinished row is touched, so two deliveries of the
 * same event running together never overwrite one another's finished outcome. */
async function finishEventRow(db: Db | typeof prisma, id: string, outcome: string, paymentTransactionId?: string | null): Promise<void> {
  await db.airwallexWebhookEvent.updateMany({
    where: { id, outcome: { in: UNFINISHED_EVENT_OUTCOMES } },
    data: { outcome, paymentTransactionId: paymentTransactionId ?? undefined, errorClass: null, errorMessage: null },
  });
}

async function markEventFailed(id: string, err: unknown): Promise<void> {
  try {
    await prisma.airwallexWebhookEvent.updateMany({
      where: { id, outcome: { in: UNFINISHED_EVENT_OUTCOMES } },
      data: { outcome: "failed", ...describeFailure(err) },
    });
  } catch (writeErr) {
    // The delivery already failed; never let recording that hide the original error.
    console.error("[payments] could not record a failed webhook event", writeErr instanceof Error ? writeErr.name : "unknown error");
  }
}

/** Claims the event's log row: inserts it, or finds the one a previous delivery left. Null when that
 * row already holds a finished outcome - nothing to do. */
async function claimEventRow(event: RawAirwallexEvent, depositIdGuess: string | null) {
  const created = await prisma.airwallexWebhookEvent.createManyAndReturn({
    data: [
      {
        id: randomUUID(),
        eventId: event.id,
        eventName: event.name,
        depositId: depositIdGuess ?? undefined,
        signatureValid: true,
        payload: event as unknown as Prisma.InputJsonValue,
        outcome: "received",
        receivedAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });
  if (created.length > 0) return created[0];

  const existing = await prisma.airwallexWebhookEvent.findUniqueOrThrow({ where: { eventId: event.id } });
  return UNFINISHED_EVENT_OUTCOMES.includes(existing.outcome) ? existing : null;
}

/** A deposit event: all of it in one transaction, with the event's outcome written in the same one. A
 * unique-constraint conflict means a competing delivery of the same deposit committed first; running
 * once more reads what it wrote and ends as a duplicate, which is the "already processed" answer. */
async function processDepositEvent(eventRowId: string, deposit: NormalizedDeposit): Promise<string[]> {
  const attempt = () =>
    prisma.$transaction(async (tx) => {
      const result = await ingestDepositInTx(tx, deposit);
      await finishEventRow(tx, eventRowId, result.outcome, result.paymentTransactionId);
      return result;
    }, WEBHOOK_TX_OPTIONS);

  try {
    return (await attempt()).notificationIds;
  } catch (err) {
    if (!isUniqueConflict(err)) throw err;
    return (await attempt()).notificationIds;
  }
}

async function processReversalEvent(eventRowId: string, depositId: string): Promise<string[]> {
  const { notificationIds } = await prisma.$transaction(async (tx) => {
    const { result, notificationIds } = await handleDepositReversedInTx(tx, depositId);
    await finishEventRow(tx, eventRowId, result.outcome, result.paymentTransactionId);
    return { notificationIds };
  }, WEBHOOK_TX_OPTIONS);
  return notificationIds;
}

/** Called only after signature verification + timestamp freshness have both already passed
 * (routes.ts/controller.ts's job) — everything from here on trusts the payload. */
export async function processWebhookEvent(event: RawAirwallexEvent): Promise<void> {
  const depositIdGuess = extractBestEffortDepositId(event.name, event.data);

  const logRow = await claimEventRow(event, depositIdGuess);
  if (!logRow) return; // already finished by an earlier delivery

  try {
    let notificationIds: string[] = [];

    if (event.name === "deposit.reversed") {
      if (!depositIdGuess) {
        await finishEventRow(prisma, logRow.id, "reversal_missing_deposit_id");
        return;
      }
      notificationIds = await processReversalEvent(logRow.id, depositIdGuess);
    } else if (isTransferEvent(event.name)) {
      // payout.transfer.paid / .failed / .cancelled - the settlement of a transfer the company sent (a
      // refund), not a deposit.
      const result = await handleTransferEvent(event.name, event.data);
      await finishEventRow(prisma, logRow.id, result.outcome, result.paymentTransactionId);
    } else {
      const normalized = normalizeDepositEvent(event.name, event.data);
      if (!normalized) {
        await finishEventRow(prisma, logRow.id, "ignored_unhandled_event_type");
        return;
      }
      notificationIds = await processDepositEvent(logRow.id, normalized);
    }

    await enqueueDispatch(notificationIds);
  } catch (err) {
    await markEventFailed(logRow.id, err);
    throw err;
  }
}

// ==========================================================
// deposit.reversed — see CLAUDE.md's deposit-reversal entry for the full design writeup
// (which of the 3 stages a reversal can land in, and what happens in each). Two of the three
// stages are unwound here; the third (after activation) is deliberately flagged only — no
// ledger unwind — per an explicit product decision not to build that without a business/legal
// call on where the already-deployed capital comes from.
// ==========================================================

const ACTIVATED_STATUSES = new Set<Investment["status"]>(["active", "matured", "withdrawn", "cancelled"]);

interface ReversalResult {
  outcome: "reversed_before_funding" | "reversed_after_funding" | "reversed_after_activation" | "reversed_after_refund" | "duplicate_ignored" | "unknown_deposit";
  paymentTransactionId: string | null;
}

/**
 * Routes a reversed deposit to whichever of the 3 stages applies, based on CURRENT state, and applies
 * it - all in the caller's transaction. The deposit's own row is locked first and its investment
 * second (the same order a deposit being ingested takes them), and everything is read back under those
 * locks, so the stage chosen cannot be made stale by a deposit being applied, or a refund being raised,
 * between choosing it and writing it. Idempotent: a reconciliation already at `reversed`/
 * `reversed_after_activation` is a no-op (a webhook retry of the same reversal).
 */
export async function handleDepositReversedInTx(tx: Db, depositId: string): Promise<{ result: ReversalResult; notificationIds: string[] }> {
  const unlocked = await tx.paymentTransaction.findFirst({ where: { airwallexRef: depositId, direction: "inbound" }, select: { id: true } });
  if (!unlocked) {
    // A reversal for a deposit id this app has never otherwise seen a settled/top_up event for.
    // Genuinely unverified whether Airwallex can ever send this — see CLAUDE.md's
    // deposit-reversal entry — so this is deliberately left as a durably-logged, unhandled case
    // rather than guessed at.
    return { result: { outcome: "unknown_deposit", paymentTransactionId: null }, notificationIds: [] };
  }

  await tx.$queryRaw`SELECT id FROM payment_transactions WHERE id = ${unlocked.id}::uuid FOR UPDATE`;
  const paymentTransaction = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: unlocked.id }, include: { reconciliation: true } });

  if (!paymentTransaction.reconciliation) {
    return { result: { outcome: "unknown_deposit", paymentTransactionId: null }, notificationIds: [] };
  }

  const investmentId = paymentTransaction.reconciliation.investmentId;
  const investment = investmentId ? await lockInvestment(tx, investmentId) : null;
  // Read again now that the investment is locked: the reconciliation can have been moved on while this
  // transaction waited for the lock.
  const reconciliation = await tx.reconciliation.findUniqueOrThrow({ where: { id: paymentTransaction.reconciliation.id } });

  if (reconciliation.status === "reversed" || reconciliation.status === "reversed_after_activation" || paymentTransaction.status === "reversed") {
    return { result: { outcome: "duplicate_ignored", paymentTransactionId: paymentTransaction.id }, notificationIds: [] };
  }

  // A deposit the company has already committed to refunding: the bank taking it back now means the
  // money would go out twice. Nothing is unwound automatically (the refund's own ledger entries
  // and the investment's state are left as they are) - a person is told at once.
  const refund = await tx.refund.findFirst({
    where: { reconciliationId: reconciliation.id, status: { in: ["queued", "failed", "sent", "completed"] } },
  });
  if (refund) {
    const notificationIds = await flagReversalAfterRefund(tx, paymentTransaction, reconciliation, refund.id, refund.source === "overpayment");
    return { result: { outcome: "reversed_after_refund", paymentTransactionId: paymentTransaction.id }, notificationIds };
  }

  if (investment && ACTIVATED_STATUSES.has(investment.status)) {
    const notificationIds = await flagReversalAfterActivation(tx, paymentTransaction, reconciliation, investment);
    return { result: { outcome: "reversed_after_activation", paymentTransactionId: paymentTransaction.id }, notificationIds };
  }

  // Only when THIS deposit was actually applied to the investment: a deposit that was matched but never
  // posted (or was unmatched) has nothing of the investor's to reverse, whatever else the investment holds.
  if (investment && PRE_ACTIVATION_FUNDED_STATUS_SET.has(investment.status) && paymentTransaction.settlesId === investment.id) {
    const notificationIds = await reverseAfterFunding(tx, paymentTransaction, reconciliation, investment);
    return { result: { outcome: "reversed_after_funding", paymentTransactionId: paymentTransaction.id }, notificationIds };
  }

  // Everything else: never matched at all (investment is null — still exception/mismatched, or
  // matched/resolved with a pending-but-unconfirmed manual-match proposal), or matched to an
  // investment that never actually got as far as recordFundsReceivedInTx posting anything for it
  // (investment still docs_signed/pending_funding). Either way, deposit_received was never posted for
  // any investment, so there's nothing beyond the suspense hold (if one exists) to reverse.
  await reverseBeforeFunding(tx, paymentTransaction, reconciliation);
  return { result: { outcome: "reversed_before_funding", paymentTransactionId: paymentTransaction.id }, notificationIds: [] };
}

/**
 * Stage 1 — before funding is applied. The deposit was either never matched to an investment at
 * all (held in suspense), or matched but never actually recorded as received for that investment.
 * Either way, nothing beyond the suspense hold (if any) needs reversing — no investor account was
 * ever touched.
 *
 * A pending manual-match ApprovalRequest for this reconciliation (if one exists) is left as-is —
 * deliberately not cancelled here, since the approvals framework has no such primitive and
 * "register the action the normal way" ruled out adding one. It's rendered harmless instead:
 * flipping reconciliation.status to "reversed" changes what computeManualMatchFingerprint
 * returns, so decideApprovalRequest's own staleness check refuses a confirm attempt before
 * execute() ever runs — and confirmManualMatch's own fresh precondition check (which only ever
 * proceeds for status ∈ {exception, mismatched}) refuses it too, as a second, independent layer.
 */
async function reverseBeforeFunding(tx: Db, paymentTransaction: PaymentTransaction, reconciliation: Reconciliation): Promise<void> {
  const suspenseHold = await isDepositHeldInSuspense(tx, reconciliation.id);

  if (suspenseHold) {
    await postTransaction(tx, {
      idempotencyKey: `deposit_reversed_from_suspense:${reconciliation.id}`,
      type: "deposit_reversed_from_suspense",
      sourceType: "reconciliation",
      sourceId: reconciliation.id,
      reference: paymentTransaction.internalRef ?? undefined,
      remarks: `Deposit ${paymentTransaction.airwallexRef} ($${paymentTransaction.amount.toFixed(2)} ${paymentTransaction.currency}) was reversed by the bank before it was ever applied to an investment — releasing its suspense hold.`,
      postings: [
        { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment", direction: "debit", amount: paymentTransaction.amount },
        { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense", direction: "credit", amount: paymentTransaction.amount },
      ],
    });
  }

  await tx.paymentTransaction.update({ where: { id: paymentTransaction.id }, data: { status: "reversed" } });
  await tx.reconciliation.update({
    where: { id: reconciliation.id },
    data: {
      status: "reversed",
      reversedAt: new Date(),
      notes: appendNote(
        reconciliation.notes,
        suspenseHold
          ? "Reversed by the bank before this deposit was ever applied to an investment — its suspense hold has been released."
          : "Reversed by the bank before this deposit was ever recorded as received for any investment — nothing was posted to reverse.",
      ),
    },
  });
}

/**
 * Stage 2 — funding was applied (this deposit's funds-received posted, the investment moved to
 * funding_received/funding_shortfall/pending_approval) but activation never ran. Takes THIS deposit
 * off the investment through detachDepositFromInvestment — the same code an admin's unmatch runs —
 * so the investment's other deposits, if it has any, stay applied and its status is recomputed from
 * them; only when none remain does it become funding_reversed.
 */
async function reverseAfterFunding(tx: Db, paymentTransaction: PaymentTransaction, reconciliation: Reconciliation, investment: Investment): Promise<string[]> {
  const detached = await detachDepositFromInvestment(tx, {
    paymentTransaction,
    investment,
    mode: "bank_reversal",
    statusIfNoneRemain: "funding_reversed",
    reasonForCancelledApprovals: "The bank took back the payment this request was raised for, so it can no longer be approved.",
    actor: SYSTEM_EVENT_ACTOR,
  });
  const amount = detached.detachedAmount;

  await tx.paymentTransaction.update({ where: { id: paymentTransaction.id }, data: { status: "reversed" } });
  await tx.reconciliation.update({
    where: { id: reconciliation.id },
    data: {
      status: "reversed",
      reversedAt: new Date(),
      notes: appendNote(
        reconciliation.notes,
        detached.remainingAmount.isZero()
          ? `Reversed by the bank after $${amount.toFixed(2)} was recorded as received but before investment ${investment.internalRef} activated — the entries recording the deposit as received have been reversed, and the investment is no longer funded.`
          : `Reversed by the bank after $${amount.toFixed(2)} was recorded as received but before investment ${investment.internalRef} activated — the entries recording this deposit as received have been reversed. The investment's other payments ($${detached.remainingAmount.toFixed(2)}) stay recorded.`,
      ),
    },
  });

  // The investor's payment was taken back and the investment is no longer funded the way it was;
  // finance is told too, since the system unwound it on its own and someone should know it happened.
  const investor = await tx.investorProfile.findUniqueOrThrow({ where: { id: investment.investorId } });
  const recipients = await getPaymentsAdminRecipientUserIds(tx);
  const payload = { investmentId: investment.id };
  return [
    ...(await notify(tx, { type: "investment.payment_reversed", userId: investor.userId, payload })).notificationIds,
    ...(await notifyMany(tx, { type: "payments.deposit_reversed_before_activation", userIds: recipients, payload })).notificationIds,
    ...detached.notificationIds,
  ];
}

/**
 * Stage 3 — the investment already ACTIVATED (capital deployed into category_allocation,
 * principal moved to locked_principal) by the time the reversal arrived. Deliberately does NOT
 * touch the ledger or the investment's own status — the deployed capital may already be
 * committed onward outside the company's own account, so a ledger-only "undo" wouldn't undo the
 * real-world fact, and this needs a product/legal decision this codebase doesn't have yet (see
 * CLAUDE.md's deposit-reversal entry).
 *
 * "Impossible to miss" mechanism, decided here: notify every PAYMENTS_ADMIN_ROLES holder via the
 * existing notifications module — the same shape kyc.case_awaiting_review already uses to tell
 * every compliance admin a new case needs eyes. Chosen over a passive status flag alone (which
 * still gets set here too, for a durable/queryable record) because a status value sitting in a
 * screen nobody is forced to open is barely more visible than a webhook log nobody reads; an
 * email lands in an inbox without anyone needing to go looking for it. No new screen, no new
 * table — entirely existing machinery (notify/notifyMany/enqueueDispatch, the mailer, the
 * static-body template rule), which is what makes this the least intrusive option available.
 */
async function flagReversalAfterActivation(tx: Db, paymentTransaction: PaymentTransaction, reconciliation: Reconciliation, investment: Investment): Promise<string[]> {
  const now = new Date();

  await tx.paymentTransaction.update({ where: { id: paymentTransaction.id }, data: { status: "reversed" } });
  await tx.reconciliation.update({
    where: { id: reconciliation.id },
    data: {
      status: "reversed_after_activation",
      reversedAt: now,
      notes: appendNote(
        reconciliation.notes,
        `Reversed by the bank after investment ${investment.internalRef} had already activated. No automatic correction has been made — this needs manual review by an admin.`,
      ),
    },
  });

  await auditLog(tx, {
    actor: SYSTEM_ACTOR_ID,
    action: "deposit_reversed_after_activation",
    entity: "reconciliation",
    entityId: reconciliation.id,
    details: { investmentId: investment.id, paymentTransactionId: paymentTransaction.id, investmentStatusAtReversal: investment.status },
  });

  const recipients = await getPaymentsAdminRecipientUserIds(tx);
  return (
    await notifyMany(tx, {
      type: "payments.deposit_reversed_after_activation",
      userIds: recipients,
      payload: { reconciliationId: reconciliation.id, investmentId: investment.id },
    })
  ).notificationIds;
}

/**
 * The bank reversed a deposit that the company had already agreed to refund (see refunds/service.ts).
 * The refund's own entries and the investment's state are deliberately left alone - unwinding
 * either would be a guess about whether the refund went out. The deposit is marked reversed and
 * every PAYMENTS_ADMIN_ROLES holder is told straight away, since money may have left twice.
 */
async function flagReversalAfterRefund(tx: Db, paymentTransaction: PaymentTransaction, reconciliation: Reconciliation, refundId: string, excessOnly: boolean): Promise<string[]> {
  await tx.paymentTransaction.update({ where: { id: paymentTransaction.id }, data: { status: "reversed" } });
  await tx.reconciliation.update({
    where: { id: reconciliation.id },
    data: {
      reversedAt: new Date(),
      notes: appendNote(
        reconciliation.notes,
        `The bank reversed this deposit after ${BRAND.company} had already agreed to refund ${excessOnly ? "the amount the investor paid over their agreed investment" : "it"}. No automatic correction has been made - this needs manual review by an admin.`,
      ),
    },
  });
  await auditLog(tx, {
    actor: SYSTEM_ACTOR_ID,
    action: "deposit_reversed_after_refund",
    entity: "reconciliation",
    entityId: reconciliation.id,
    details: { refundId, paymentTransactionId: paymentTransaction.id },
  });
  const recipients = await getPaymentsAdminRecipientUserIds(tx);
  return (await notifyMany(tx, { type: "payments.deposit_reversed_after_refund", userIds: recipients, payload: { reconciliationId: reconciliation.id, refundId } })).notificationIds;
}

// ==========================================================
// Admin resolution - item 4 of the task.
// ==========================================================

function shapePaymentTransaction(row: PaymentTransaction) {
  return {
    id: row.id,
    direction: row.direction,
    method: row.method,
    internalRef: row.internalRef,
    airwallexRef: row.airwallexRef,
    payerReference: row.payerReference,
    amount: row.amount.toFixed(2),
    currency: row.currency,
    fees: row.fees ? row.fees.toFixed(2) : null,
    payerName: row.payerName,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}

interface ReconciliationExtras {
  pendingApprovalRequestId: string | null;
  pendingUnmatchRequestId: string | null;
  refund: ActiveRefundSummary | null;
  actors: Map<string, ActorRef>;
}

function shapeReconciliation(row: Reconciliation & { paymentTransaction: PaymentTransaction }, extras: ReconciliationExtras) {
  return {
    id: row.id,
    status: row.status,
    unmatchedReason: row.unmatchedReason,
    investmentId: row.investmentId,
    notes: row.notes,
    resolvedBy: actorOf(row.resolvedBy, extras.actors),
    reconciledAt: row.reconciledAt ? row.reconciledAt.toISOString() : null,
    reversedAt: row.reversedAt ? row.reversedAt.toISOString() : null,
    // A second admin had no way to see that a proposal was already pending before hitting the 409
    // themselves. Computed (not stored) — a pending ApprovalRequest for this reconciliation, if one
    // exists — so it can never drift from the approvals table it's reading, and disappears on its own
    // the moment that request is confirmed, rejected or withdrawn.
    pendingApprovalRequestId: extras.pendingApprovalRequestId,
    // Same, for a proposal to take this deposit back off its investment.
    pendingUnmatchRequestId: extras.pendingUnmatchRequestId,
    // The refund in force for this deposit, if any (rejected and cancelled ones are not shown) -
    // computed, so the screen can show "a refund is in progress" and link to it.
    refund: extras.refund,
    paymentTransaction: shapePaymentTransaction(row.paymentTransaction),
  };
}

/** Batches "is there a pending request of this action for this reconciliation" across a whole page
 * of rows in one query, instead of one query per row. */
async function findPendingRequestIds(action: "manual_match" | "unmatch", reconciliationIds: string[]): Promise<Map<string, string>> {
  if (reconciliationIds.length === 0) return new Map();
  const pending = await prisma.approvalRequest.findMany({
    where: { entityType: "reconciliation", action, status: "pending", entityId: { in: reconciliationIds } },
    select: { id: true, entityId: true },
  });
  return new Map(pending.map((p) => [p.entityId, p.id]));
}

async function shapeReconciliations(rows: (Reconciliation & { paymentTransaction: PaymentTransaction })[]) {
  const ids = rows.map((r) => r.id);
  const [pendingMatch, pendingUnmatch, refunds, actors] = await Promise.all([
    findPendingRequestIds("manual_match", ids),
    findPendingRequestIds("unmatch", ids),
    activeRefundSummaries("reconciliation", ids),
    resolveActors(prisma, rows.map((r) => r.resolvedBy)),
  ]);
  return rows.map((row) =>
    shapeReconciliation(row, {
      pendingApprovalRequestId: pendingMatch.get(row.id) ?? null,
      pendingUnmatchRequestId: pendingUnmatch.get(row.id) ?? null,
      refund: refunds.get(row.id) ?? null,
      actors,
    }),
  );
}

/** Deposits held aside with no investment: the one definition behind `needsReview` on the list and the dashboard's count. */
export const RECONCILIATION_NEEDS_REVIEW_STATUSES = ["exception", "mismatched"] as const;

export function reconciliationListWhere(query: Pick<ListReconciliationsQueryInput, "status" | "investmentId" | "needsReview">): Prisma.ReconciliationWhereInput {
  return {
    ...(query.status ? { status: query.status } : {}),
    ...(query.investmentId ? { investmentId: query.investmentId } : {}),
    ...(query.needsReview ? { AND: [{ status: { in: [...RECONCILIATION_NEEDS_REVIEW_STATUSES] } }] } : {}),
  };
}

export async function listReconciliations(query: ListReconciliationsQueryInput) {
  const where = reconciliationListWhere(query);
  const [rows, total] = await Promise.all([
    prisma.reconciliation.findMany({
      where,
      include: { paymentTransaction: true },
      orderBy: { paymentTransaction: { createdAt: "desc" } },
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.reconciliation.count({ where }),
  ]);

  return {
    reconciliations: await shapeReconciliations(rows),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

export async function getReconciliation(id: string) {
  const row = await prisma.reconciliation.findUnique({ where: { id }, include: { paymentTransaction: true } });
  if (!row) throw new NotFoundError("Reconciliation");
  return { reconciliation: (await shapeReconciliations([row]))[0] };
}

// ==========================================================
// Manual match — now routed through the generic maker-checker framework (see CLAUDE.md's
// manual-match entry for the full design writeup). One admin PROPOSES which investment a
// suspense-held deposit belongs to; a DIFFERENT admin must CONFIRM it (via the existing generic
// POST /admin/approvals/:id/approve — nothing payments-specific needed there) before the deposit
// actually posts. Registered as an ordinary approval action (entityType="reconciliation",
// action="manual_match") the normal way — nothing in approvals/registry.ts or service.ts changes
// for this.
// ==========================================================

// Same roles as the reconciliation admin screen itself (PAYMENTS_ADMIN_ROLES) may propose a
// match; only the same roles that may approve an investment's activation (ACTIVATION_APPROVER_
// ROLES, exported from investments/activation.ts — imported, not copied, so the two can't drift)
// may confirm one. Per the task: "Use the same roles as the reconciliation screen for raising,
// and the same approver rule as activation."
const MANUAL_MATCH_RAISER_ROLES = PAYMENTS_ADMIN_ROLES;
const MANUAL_MATCH_APPROVER_ROLES = ACTIVATION_APPROVER_ROLES;

interface ManualMatchPayload {
  investmentId: string;
}

function isManualMatchPayload(payload: unknown): payload is ManualMatchPayload {
  return typeof payload === "object" && payload !== null && typeof (payload as { investmentId?: unknown }).investmentId === "string";
}

/** Raise time only — the reconciliation's own status/investmentId are deliberately NOT mutated
 * here (see the module-level design note above resolveReconciliation below): a proposal that's
 * later rejected must leave the reconciliation exactly as findable/actionable as it was before,
 * with nothing to revert. This fingerprint exists purely to catch the reconciliation having been
 * settled some OTHER way (e.g. the automatic webhook path winning a race against this proposal)
 * between raise and confirm — computeFingerprint only ever receives entityId (the reconciliation
 * id), never the proposal's payload, so it can't see which investment was proposed. */
async function computeManualMatchFingerprint(tx: Prisma.TransactionClient, reconciliationId: string): Promise<string> {
  const reconciliation = await tx.reconciliation.findUnique({ where: { id: reconciliationId }, select: { status: true } });
  return reconciliation ? reconciliation.status : "missing";
}

async function describeManualMatch(reconciliationId: string, payload: unknown): Promise<Record<string, unknown> | null> {
  const reconciliation = await prisma.reconciliation.findUnique({ where: { id: reconciliationId }, include: { paymentTransaction: true } });
  if (!reconciliation) return null;
  const investmentId = isManualMatchPayload(payload) ? payload.investmentId : null;
  const investment = investmentId
    ? await prisma.investment.findUnique({ where: { id: investmentId }, include: { investor: { select: { fullName: true, user: { select: { email: true } } } } } })
    : null;
  return {
    reconciliationStatus: reconciliation.status,
    depositAmount: reconciliation.paymentTransaction.amount.toFixed(2),
    depositCurrency: reconciliation.paymentTransaction.currency,
    airwallexRef: reconciliation.paymentTransaction.airwallexRef,
    proposedInvestmentId: investmentId,
    proposedInvestmentRef: investment?.internalRef ?? null,
    proposedInvestorName: investment?.investor.fullName ?? null,
    proposedInvestorEmail: investment?.investor.user.email ?? null,
  };
}

/** Who every one of these manual-match proposals concerns — the deposit's amount/currency come
 * from the reconciliation itself (entityId); the investor/investment/package come from the
 * PROPOSED investment on each entry's own payload, since two proposals on the same reconciliation
 * can genuinely name different investments (a rejected proposal followed by a new one). Batched:
 * one query for the reconciliations, one for the proposed investments. */
async function resolveManualMatchSubjects(db: ApprovalDb, entries: ApprovalSubjectEntry[]): Promise<Map<string, ApprovalSubject>> {
  const reconciliationIds = [...new Set(entries.map((e) => e.entityId))];
  const investmentIds = [...new Set(entries.map((e) => (isManualMatchPayload(e.payload) ? e.payload.investmentId : null)).filter((id): id is string => id !== null))];

  const [reconciliations, investments] = await Promise.all([
    db.reconciliation.findMany({ where: { id: { in: reconciliationIds } }, include: { paymentTransaction: true } }),
    investmentIds.length > 0
      ? db.investment.findMany({
          where: { id: { in: investmentIds } },
          include: { investor: { select: { fullName: true, investorRfid: true, user: { select: { email: true } } } }, package: { select: { name: true } } },
        })
      : Promise.resolve([]),
  ]);
  const reconciliationById = new Map(reconciliations.map((r) => [r.id, r]));
  const investmentById = new Map(investments.map((i) => [i.id, i]));

  const result = new Map<string, ApprovalSubject>();
  for (const entry of entries) {
    const reconciliation = reconciliationById.get(entry.entityId);
    const proposedInvestmentId = isManualMatchPayload(entry.payload) ? entry.payload.investmentId : null;
    const investment = proposedInvestmentId ? investmentById.get(proposedInvestmentId) : undefined;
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

/**
 * The "reconciliation:manual_match" approval's execute() — runs inside decideApprovalRequest's
 * own transaction (approvals/service.ts), exactly once, only once a DIFFERENT admin has
 * confirmed the proposal (maker != checker is enforced by the framework itself, not here — see
 * CLAUDE.md's approvals entry). Does its own fresh precondition checks against both the
 * reconciliation's and the investment's current state — same discipline as
 * investments/activation.ts's activateInvestment, which this mirrors closely.
 *
 * Deliberately does NOT call the standalone `resolveReconciliation`/`applyMatch` helpers below
 * (the automatic path's own entry points) — both of those open their own `prisma.$transaction`,
 * which can't be nested inside the transaction this execute() is already running inside of.
 * Instead this inlines the same sequence of writes directly against the `tx` it's handed, ending
 * with `recordFundsReceivedInTx` — the EXACT SAME function (not a re-implementation) the
 * automatic webhook path's `applyMatch` calls via its `recordFundsReceived` wrapper — which is
 * what makes "the ledger outcome is identical to an automatic match" true by construction, not
 * by two code paths happening to agree.
 */
async function confirmManualMatch(tx: Prisma.TransactionClient, ctx: ApprovalExecutionContext): Promise<ApprovalExecutionResult> {
  const reconciliationId = ctx.entityId;
  if (!isManualMatchPayload(ctx.payload)) {
    throw new ConflictError("This approval request is missing its proposed investmentId");
  }
  const { investmentId } = ctx.payload;

  // Locks first, in the order every deposit path takes them: the deposit's own row, then the
  // investment's. Everything below is read and decided under both, so a deposit being applied to this
  // investment meanwhile either finished before (and is seen) or waits for this decision.
  const unlockedReconciliation = await tx.reconciliation.findUnique({ where: { id: reconciliationId }, select: { paymentTransactionId: true } });
  if (!unlockedReconciliation) throw new NotFoundError("Reconciliation");
  await tx.$queryRaw`SELECT id FROM payment_transactions WHERE id = ${unlockedReconciliation.paymentTransactionId}::uuid FOR UPDATE`;
  const lockedInvestment = await tx.investment.findUnique({ where: { id: investmentId }, select: { id: true } });
  if (!lockedInvestment) throw new NotFoundError("Investment");
  await lockInvestment(tx, lockedInvestment.id);

  const reconciliation = await tx.reconciliation.findUniqueOrThrow({ where: { id: reconciliationId }, include: { paymentTransaction: true } });
  // Whitelist the only two statuses a manual match is ever confirmable FROM — not a blacklist of
  // "matched"/"resolved" — so a reconciliation that moved to "reversed"/"reversed_after_
  // activation" underneath a pending proposal (see CLAUDE.md's deposit-reversal entry) is also
  // refused here, as a second, independent layer behind computeManualMatchFingerprint's own
  // staleness check (which would already have refused this before execute() ever ran, since its
  // fingerprint is exactly this status).
  if (reconciliation.status !== "exception" && reconciliation.status !== "mismatched") {
    throw new ConflictError("This reconciliation is no longer awaiting a manual-match confirmation");
  }

  const investment = await tx.investment.findUnique({ where: { id: investmentId } });
  if (!investment) throw new NotFoundError("Investment");
  if (!MANUALLY_MATCHABLE_STATUSES.has(investment.status)) {
    throw new ConflictError(
      `Investment ${investment.internalRef} isn't currently awaiting funds, so it can't be matched to this deposit`,
    );
  }
  if (investment.status === "funding_shortfall") {
    // The same refusal an automatic top-up makes (classifyAndMatch): not while a refund of the
    // investment's whole payment is in flight.
    const activeRefund = await tx.refund.findFirst({
      where: { investmentId: investment.id, source: "investment", status: { in: REFUND_IN_PROGRESS_STATUSES } },
      select: { id: true },
    });
    if (activeRefund) {
      throw new ConflictError(`Investment ${investment.internalRef} already has a refund of its whole payment in progress, so this deposit can't be added to it.`);
    }
  }

  // Release the suspense hold — identical posting shape to releaseSuspenseHold below, just
  // issued directly against this execute()'s own `tx` instead of that helper's separate
  // transaction (see this function's doc comment for why it can't call that helper directly).
  const amount = reconciliation.paymentTransaction.amount;
  // The match is an approval: its requester is the maker and its decider the checker on everything it books (the deposit too, below).
  const ledgerActors = await approvalLedgerActors(tx, ctx.requestId);
  await postTransaction(tx, {
    // One per match (the request's own id): a deposit can be held, matched, taken back off and held
    // again, and a repeated key would be skipped by the ledger instead of releasing the new hold.
    idempotencyKey: `deposit_suspense_released:${reconciliation.id}:${ctx.requestId}`,
    type: "deposit_suspense_released",
    ...ledgerActors,
    sourceType: "reconciliation",
    sourceId: reconciliation.id,
    remarks: `Reconciliation ${reconciliation.id} manually matched (maker-checker confirmed) — releasing its $${amount.toFixed(2)} ${reconciliation.paymentTransaction.currency} hold from suspense before applying it to the matched investment.`,
    postings: [
      { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "manual_adjustment", direction: "debit", amount },
      { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "suspense", direction: "credit", amount },
    ],
  });

  await tx.paymentTransaction.update({
    where: { id: reconciliation.paymentTransactionId },
    data: { internalRef: investment.internalRef, settlesType: "investment", settlesId: investment.id },
  });

  // "Who confirmed this" — the terminal (this) approved decision, found by querying
  // ApprovalDecision directly rather than threading a checkerId through
  // ApprovalExecutionContext, which would mean changing the generic framework's interface for
  // one action (see CLAUDE.md: "register it as an action type the normal way, so nothing in the
  // framework changes"). By the time execute() runs, decideApprovalRequest has already inserted
  // this decision inside this SAME transaction (approvals/service.ts) — visible here via `tx`.
  const terminalDecision = await tx.approvalDecision.findFirst({
    where: { approvalRequestId: ctx.requestId, decision: "approved" },
    orderBy: { createdAt: "desc" },
  });

  await tx.reconciliation.update({
    where: { id: reconciliation.id },
    data: { status: "resolved", investmentId: investment.id, resolvedBy: terminalDecision?.decidedBy ?? null, reconciledAt: new Date() },
  });

  await auditLog(tx, {
    actor: terminalDecision?.decidedBy ?? SYSTEM_ACTOR_ID,
    action: "reconciliation_manual_match",
    entity: "reconciliation",
    entityId: reconciliation.id,
    details: { investmentId: investment.id, paymentTransactionId: reconciliation.paymentTransactionId, approvalRequestId: ctx.requestId },
  });

  const matchMeta = { ip: null, userAgent: `reconciliation-manual-match:${ctx.requestId}` };

  // The matched investment's status changes are recorded against the admin who confirmed the match,
  // not the system actor the funds-received code runs as.
  const decider = terminalDecision ? adminEventActor(terminalDecision.decidedBy) : SYSTEM_EVENT_ACTOR;

  if (investment.status === "funding_shortfall") {
    const topUp = await applyShortfallTopUpInTx(tx, SYSTEM_ACTOR_ID, ["system"], investment.id, amount.toFixed(2), reconciliation.paymentTransactionId, matchMeta, decider, ledgerActors);
    return { notificationIds: topUp.notificationIds };
  }

  if (investment.status === "docs_signed") {
    await ensurePendingFunding(investment.id, tx, decider, { via: "manual_match" });
  }

  const fresh = await tx.investment.findUniqueOrThrow({ where: { id: investment.id } });
  if (fresh.status !== "pending_funding") {
    // Cannot happen under the lock taken above; if it ever does, refuse rather than record this
    // deposit as handled when nothing was posted for it. The whole decision rolls back.
    throw new ConflictError(
      `Investment ${investment.internalRef} isn't waiting for its first payment any more, so this deposit could not be applied to it.`,
    );
  }

  // THE reuse point — see this function's doc comment: identical code path to the automatic
  // match, not a parallel implementation of it.
  const funded = await recordFundsReceivedInTx(tx, SYSTEM_ACTOR_ID, ["system"], investment.id, amount.toFixed(2), matchMeta, reconciliation.paymentTransactionId, decider, ledgerActors);
  return { notificationIds: funded.notificationIds };
}

registerApprovalAction({
  entityType: "reconciliation",
  action: "manual_match",
  movesMoney: true,
  summary:
    "Manually attributes a suspense-held, unmatched deposit to a specific investment, releasing the suspense hold and posting the deposit as received once confirmed.",
  raiserRoles: MANUAL_MATCH_RAISER_ROLES,
  approverRoles: MANUAL_MATCH_APPROVER_ROLES,
  computeFingerprint: computeManualMatchFingerprint,
  describe: describeManualMatch,
  resolveSubjects: resolveManualMatchSubjects,
  execute: confirmManualMatch,
  // Proposing a match changes nothing on the reconciliation (see computeManualMatchFingerprint), and
  // whether one is pending is read live from the request's status — so withdrawing needs no undoing.
  // The deposit can be matched again, or refunded, the moment the request stops being pending.
  onWithdrawn: async () => {},
});

/**
 * Proposes a manual match — no longer applies it. Validates the same preconditions the old,
 * immediate `resolveReconciliation` always did (reconciliation not already matched/resolved,
 * target investment exists and is awaiting funds) and refuses to raise a second proposal while
 * one is already pending, then raises a "reconciliation:manual_match" approval request. The
 * deposit does not post, and the reconciliation's own status/investmentId are NOT changed, until
 * a different admin confirms it via the generic `POST /admin/approvals/:id/approve` — see
 * CLAUDE.md's manual-match entry for why nothing is mutated on the reconciliation row at this
 * step (a rejected proposal must leave nothing to revert).
 */
export async function proposeManualMatch(adminId: string, adminRoles: string[], id: string, investmentId: string, meta: { ip?: string | null; userAgent?: string | null } = {}) {
  const { dto, notificationIds, afterCommit } = await prisma.$transaction(async (tx) => {
    // Serialise proposals for one deposit: its row first (the first lock every deposit path takes), then
    // the reconciliation's own. Both are held to the end, so the "already pending?" check and the raise
    // below cannot interleave with another proposal — two simultaneous ones can never both pass.
    const unlocked = await tx.reconciliation.findUnique({ where: { id }, select: { paymentTransactionId: true } });
    if (!unlocked) throw new NotFoundError("Reconciliation");
    await tx.$queryRaw`SELECT id FROM payment_transactions WHERE id = ${unlocked.paymentTransactionId}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM reconciliations WHERE id = ${id}::uuid FOR UPDATE`;

    const reconciliation = await tx.reconciliation.findUnique({ where: { id }, include: { paymentTransaction: true } });
    if (!reconciliation) throw new NotFoundError("Reconciliation");

    // Same whitelist reasoning as confirmManualMatch's own check — a reconciliation that's already
    // matched/resolved/reversed/reversed_after_activation is never a valid proposal target.
    if (reconciliation.status !== "exception" && reconciliation.status !== "mismatched") {
      throw new ConflictError("This reconciliation has nothing left to resolve");
    }

    const existingPending = await tx.approvalRequest.findFirst({
      where: { entityType: "reconciliation", entityId: id, action: "manual_match", status: "pending" },
    });
    if (existingPending) {
      throw new ConflictError(
        `A manual match for this reconciliation is already awaiting a second admin's confirmation (approval request ${existingPending.id})`,
      );
    }

    const investment = await tx.investment.findUnique({ where: { id: investmentId } });
    if (!investment) throw new NotFoundError("Investment");
    if (!MANUALLY_MATCHABLE_STATUSES.has(investment.status)) {
      throw new BadRequestError(
        `Investment ${investment.internalRef} isn't currently awaiting funds, so it can't be matched to this deposit`,
      );
    }

    return raiseApprovalRequestInTx(
      tx,
      adminId,
      adminRoles,
      {
        entityType: "reconciliation",
        action: "manual_match",
        entityId: id,
        payload: { investmentId },
        requestedAmount: reconciliation.paymentTransaction.amount.toString(),
        remarks: `Proposed match: deposit ${reconciliation.paymentTransaction.airwallexRef ?? reconciliation.paymentTransactionId} ($${reconciliation.paymentTransaction.amount.toFixed(2)} ${reconciliation.paymentTransaction.currency}) against investment ${investment.internalRef}.`,
      },
      meta,
    );
  });
  await enqueueDispatch(notificationIds);
  // The super admin's direct match executes at once; the alert about it (approvals/directAction.ts) goes out now that it has committed.
  await runAfterCommit(afterCommit);

  return { approvalRequest: dto };
}
