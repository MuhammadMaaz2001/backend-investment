import { randomUUID } from "node:crypto";
import { prisma } from "../lib/prisma";
import { Prisma } from "../generated/prisma/client";
import { notifyMany, enqueueDispatch } from "../notifications/service";
import { getPaymentsAdminRecipientUserIds } from "../notifications/recipients";
import type { NotificationEventType } from "../notifications/events";
import { STUCK_WEBHOOK_EVENT_AGE_MS } from "../config/constants";
import { NO_LINKS, resolveEventPaymentIds, resolvePaymentLinks, resolveReconciliationLinks, type RecordLinks } from "./links";

/**
 * Payment records that did not finish, and the periodic check that tells payments admins about them.
 *
 * A delivery's work is one transaction (payments/service.ts), so a stuck record means something the
 * transaction boundary was meant to rule out - an event that keeps failing, or a row left by code that
 * ran before the boundary existed. This is the backstop that makes either visible. It reads only; it
 * repairs nothing.
 */

export type StuckRecordKind =
  | "webhook_event"
  | "payment_without_reconciliation"
  | "applied_without_posting"
  | "unmatched_without_hold"
  | "reversal_before_deposit";

export interface StuckWebhookEvent {
  id: string;
  eventId: string;
  eventName: string;
  outcome: string;
  depositId: string | null;
  errorClass: string | null;
  errorMessage: string | null;
  receivedAt: string;
  /** What this event is about on our side (payment, reconciliation, refund, investment), where one exists. */
  links: RecordLinks;
}

export interface StuckReversal {
  id: string;
  eventId: string;
  depositId: string;
  receivedAt: string;
  paymentTransactionId: string;
  amount: string;
  currency: string;
  links: RecordLinks;
}

export interface StuckPaymentWithoutReconciliation {
  paymentTransactionId: string;
  airwallexRef: string | null;
  amount: string;
  currency: string;
  createdAt: string;
  links: RecordLinks;
}

export interface StuckReconciliation {
  reconciliationId: string;
  paymentTransactionId: string;
  investmentId: string | null;
  status: string;
  amount: string;
  currency: string;
  createdAt: string;
  links: RecordLinks;
}

export interface StuckPaymentRecords {
  checkedAt: string;
  webhookEventMinimumAgeMinutes: number;
  counts: {
    webhookEvents: number;
    paymentsWithoutReconciliation: number;
    appliedWithoutPosting: number;
    unmatchedWithoutHold: number;
    reversalsBeforeDeposit: number;
    total: number;
  };
  /** Events logged but never finished (`received`) or rolled back (`failed`), older than the minimum age. */
  webhookEvents: StuckWebhookEvent[];
  /** Inbound payment rows with no reconciliation at all: money arrived and nothing says where it went. */
  paymentsWithoutReconciliation: StuckPaymentWithoutReconciliation[];
  /** Matched or resolved reconciliations with no funds-received entry for their deposit. */
  appliedWithoutPosting: StuckReconciliation[];
  /** Unmatched reconciliations (exception/mismatched) with no suspense-hold entry. */
  unmatchedWithoutHold: StuckReconciliation[];
  /** Reversal events recorded as `unknown_deposit` (no such deposit when they arrived) whose deposit now
   * exists and has not been reversed: the bank took back money the ledger still shows as received. */
  reversalsBeforeDeposit: StuckReversal[];
}

interface ReconciliationRow {
  reconciliationId: string;
  paymentTransactionId: string;
  investmentId: string | null;
  status: string;
  amount: Prisma.Decimal;
  currency: string;
  createdAt: Date;
}

function shapeReconciliationRow(row: ReconciliationRow, links: RecordLinks): StuckReconciliation {
  return {
    links,
    reconciliationId: row.reconciliationId,
    paymentTransactionId: row.paymentTransactionId,
    investmentId: row.investmentId,
    status: row.status,
    amount: new Prisma.Decimal(row.amount).toFixed(2),
    currency: row.currency,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function findStuckPaymentRecords(now: Date = new Date()): Promise<StuckPaymentRecords> {
  const eventCutoff = new Date(now.getTime() - STUCK_WEBHOOK_EVENT_AGE_MS);

  const events = await prisma.airwallexWebhookEvent.findMany({
    where: { outcome: { in: ["received", "failed"] }, receivedAt: { lt: eventCutoff } },
    orderBy: { receivedAt: "asc" },
  });

  const paymentsWithout = await prisma.paymentTransaction.findMany({
    where: { direction: "inbound", reconciliation: { is: null } },
    orderBy: { createdAt: "asc" },
  });

  // A deposit's funds-received entry is keyed on the investment and the deposit (investments/
  // depositKeys.ts) — with a trailing counter when the deposit was applied again after being taken
  // back off — or, on rows written before that, on the investment alone for its first deposit. That
  // older key cannot say which deposit it belongs to, so it only counts for the investment's earliest
  // matched/resolved reconciliation; a later one with only that key has none of its own.
  const appliedWithoutPosting = await prisma.$queryRaw<ReconciliationRow[]>`
    SELECT r.id AS "reconciliationId", r.payment_transaction_id AS "paymentTransactionId", r.investment_id AS "investmentId",
           r.status::text AS "status", pt.amount AS "amount", pt.currency AS "currency", pt.created_at AS "createdAt"
    FROM reconciliations r
    JOIN payment_transactions pt ON pt.id = r.payment_transaction_id
    WHERE r.status IN ('matched', 'resolved')
      AND r.investment_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM ledger_transactions lt
        WHERE lt.idempotency_key LIKE 'deposit_received:' || r.investment_id::text || ':' || r.payment_transaction_id::text || '%'
      )
      AND NOT (
        EXISTS (SELECT 1 FROM ledger_transactions lt WHERE lt.idempotency_key = 'deposit_received:' || r.investment_id::text)
        AND r.id = (
          SELECT r2.id FROM reconciliations r2
          JOIN payment_transactions p2 ON p2.id = r2.payment_transaction_id
          WHERE r2.investment_id = r.investment_id AND r2.status IN ('matched', 'resolved')
          ORDER BY p2.created_at ASC, r2.id ASC
          LIMIT 1
        )
      )
    ORDER BY pt.created_at ASC
  `;

  const unmatchedWithoutHold = await prisma.$queryRaw<ReconciliationRow[]>`
    SELECT r.id AS "reconciliationId", r.payment_transaction_id AS "paymentTransactionId", r.investment_id AS "investmentId",
           r.status::text AS "status", pt.amount AS "amount", pt.currency AS "currency", pt.created_at AS "createdAt"
    FROM reconciliations r
    JOIN payment_transactions pt ON pt.id = r.payment_transaction_id
    WHERE r.status IN ('exception', 'mismatched')
      AND (
        SELECT COUNT(*) FILTER (WHERE lt.type = 'deposit_held_in_suspense')
             - COUNT(*) FILTER (WHERE lt.type IN ('deposit_suspense_released', 'deposit_reversed_from_suspense'))
        FROM ledger_transactions lt
        WHERE lt.source_type::text = 'reconciliation' AND lt.source_id = r.id
      ) <= 0
    ORDER BY pt.created_at ASC
  `;

  // A reversal that beat its own deposit's commit is final (never retried), so it is looked for here
  // instead: its deposit exists now, and nothing has reversed it since.
  const unknownReversals = await prisma.airwallexWebhookEvent.findMany({
    where: { eventName: "deposit.reversed", outcome: "unknown_deposit", depositId: { not: null } },
    orderBy: { receivedAt: "asc" },
  });
  const depositsNowKnown = unknownReversals.length
    ? await prisma.paymentTransaction.findMany({
        where: { direction: "inbound", airwallexRef: { in: unknownReversals.map((e) => e.depositId!) }, status: { not: "reversed" } },
      })
    : [];
  const depositByRef = new Map(depositsNowKnown.map((p) => [p.airwallexRef, p]));

  const [eventPayments, paymentLinks, reconciliationLinks] = await Promise.all([
    resolveEventPaymentIds(events),
    resolvePaymentLinks([...paymentsWithout.map((p) => p.id), ...depositsNowKnown.map((p) => p.id)]),
    resolveReconciliationLinks([...appliedWithoutPosting, ...unmatchedWithoutHold].map((r) => r.reconciliationId)),
  ]);
  const eventLinks = await resolvePaymentLinks([...eventPayments.values()].filter((v): v is string => Boolean(v)));

  const result: StuckPaymentRecords = {
    checkedAt: now.toISOString(),
    webhookEventMinimumAgeMinutes: Math.round(STUCK_WEBHOOK_EVENT_AGE_MS / 60_000),
    counts: { webhookEvents: 0, paymentsWithoutReconciliation: 0, appliedWithoutPosting: 0, unmatchedWithoutHold: 0, reversalsBeforeDeposit: 0, total: 0 },
    webhookEvents: events.map((e) => ({
      id: e.id,
      eventId: e.eventId,
      eventName: e.eventName,
      outcome: e.outcome,
      depositId: e.depositId,
      errorClass: e.errorClass,
      errorMessage: e.errorMessage,
      receivedAt: e.receivedAt.toISOString(),
      links: eventLinks.get(eventPayments.get(e.id) ?? "") ?? NO_LINKS,
    })),
    paymentsWithoutReconciliation: paymentsWithout.map((p) => ({
      paymentTransactionId: p.id,
      airwallexRef: p.airwallexRef,
      amount: p.amount.toFixed(2),
      currency: p.currency,
      createdAt: p.createdAt.toISOString(),
      links: paymentLinks.get(p.id) ?? NO_LINKS,
    })),
    appliedWithoutPosting: appliedWithoutPosting.map((r) => shapeReconciliationRow(r, reconciliationLinks.get(r.reconciliationId) ?? NO_LINKS)),
    unmatchedWithoutHold: unmatchedWithoutHold.map((r) => shapeReconciliationRow(r, reconciliationLinks.get(r.reconciliationId) ?? NO_LINKS)),
    reversalsBeforeDeposit: unknownReversals.flatMap((e) => {
      const deposit = depositByRef.get(e.depositId);
      return deposit
        ? [
            {
              id: e.id,
              eventId: e.eventId,
              depositId: e.depositId!,
              receivedAt: e.receivedAt.toISOString(),
              paymentTransactionId: deposit.id,
              amount: deposit.amount.toFixed(2),
              currency: deposit.currency,
              links: paymentLinks.get(deposit.id) ?? NO_LINKS,
            },
          ]
        : [];
    }),
  };
  result.counts.webhookEvents = result.webhookEvents.length;
  result.counts.paymentsWithoutReconciliation = result.paymentsWithoutReconciliation.length;
  result.counts.appliedWithoutPosting = result.appliedWithoutPosting.length;
  result.counts.unmatchedWithoutHold = result.unmatchedWithoutHold.length;
  result.counts.reversalsBeforeDeposit = result.reversalsBeforeDeposit.length;
  result.counts.total =
    result.counts.webhookEvents +
    result.counts.paymentsWithoutReconciliation +
    result.counts.appliedWithoutPosting +
    result.counts.unmatchedWithoutHold +
    result.counts.reversalsBeforeDeposit;
  return result;
}

/** Every stuck record as a (kind, id) pair - the identity the alert de-duplication keys on. */
export function stuckRecordKeys(found: StuckPaymentRecords): { kind: StuckRecordKind; recordId: string }[] {
  return [
    ...found.webhookEvents.map((r) => ({ kind: "webhook_event" as const, recordId: r.id })),
    ...found.paymentsWithoutReconciliation.map((r) => ({ kind: "payment_without_reconciliation" as const, recordId: r.paymentTransactionId })),
    ...found.appliedWithoutPosting.map((r) => ({ kind: "applied_without_posting" as const, recordId: r.reconciliationId })),
    ...found.unmatchedWithoutHold.map((r) => ({ kind: "unmatched_without_hold" as const, recordId: r.reconciliationId })),
    ...found.reversalsBeforeDeposit.map((r) => ({ kind: "reversal_before_deposit" as const, recordId: r.id })),
  ];
}

const ALERT_TYPE_BY_KIND: Record<StuckRecordKind, NotificationEventType> = {
  webhook_event: "payments.stuck_webhook_event",
  payment_without_reconciliation: "payments.stuck_payment_without_reconciliation",
  applied_without_posting: "payments.stuck_applied_without_posting",
  unmatched_without_hold: "payments.stuck_unmatched_without_hold",
  reversal_before_deposit: "payments.stuck_reversal_before_deposit",
};

/**
 * Emails every payments admin about the records in `keys` not alerted before - one email per kind per
 * call, however many new records of that kind there were (an email carries no case data, so it could
 * not tell them apart). Each record is alerted exactly once: its alert row and the notifications are
 * written in one transaction, and the alert row is unique on (kind, record), so a record found again
 * on every later run - or by two runs at once - never produces a second email. Shared with the daily
 * comparison with Airwallex (payments/reverseReconciliation.ts). Returns how many records were new.
 */
export async function alertNewRecords(
  keys: { kind: string; recordId: string }[],
  typeByKind: Record<string, NotificationEventType>,
  now: Date,
): Promise<number> {
  if (keys.length === 0) return 0;
  const { newKeys, notificationIds } = await prisma.$transaction(async (tx) => {
    const created = await tx.stuckRecordAlert.createManyAndReturn({
      data: keys.map((k) => ({ id: randomUUID(), kind: k.kind, recordId: k.recordId, firstAlertedAt: now })),
      skipDuplicates: true,
    });
    const newKinds = new Set(created.map((c) => c.kind));
    const ids: string[] = [];
    if (newKinds.size > 0) {
      const recipients = await getPaymentsAdminRecipientUserIds(tx);
      for (const kind of newKinds) {
        ids.push(...(await notifyMany(tx, { type: typeByKind[kind], userIds: recipients })).notificationIds);
      }
    }
    return { newKeys: created.length, notificationIds: ids };
  });

  await enqueueDispatch(notificationIds);
  return newKeys;
}

/**
 * The 15-minute job: finds stuck records and emails every payments admin about the ones not alerted
 * before (see alertNewRecords). Returns how many records were newly alerted.
 */
export async function runStuckRecordCheck(now: Date = new Date()): Promise<{ found: number; newlyAlerted: number }> {
  const found = await findStuckPaymentRecords(now);
  const keys = stuckRecordKeys(found);
  if (keys.length === 0) return { found: 0, newlyAlerted: 0 };
  return { found: keys.length, newlyAlerted: await alertNewRecords(keys, ALERT_TYPE_BY_KIND, now) };
}
