import { z } from "zod";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { PaymentDirection, PaymentMethod, PaymentTransactionStatus, ReconciliationStatus, ReconciliationUnmatchedReason } from "../generated/prisma/client";

// ==========================================================
// Slice 3, 6.7 "Airwallex inbound" — see CLAUDE.md's payments-webhook entry for the full design
// writeup.
// ==========================================================

// Deliberately loose — Airwallex's own event envelope is stable (id/name/data), but `data`'s
// shape genuinely differs per event name (confirmed live: deposit.settled's data.reference sits
// next to data.id/data.payer.name; balance.ga.top_up's data.reference sits next to
// data.transaction_reference.deposit_id/payer_name, with currency under `ccy` not `currency`) —
// service.ts's normalizeDepositEvent is what actually interprets `data` per event name.
// Validating `data` any more strictly here would mean re-guessing that shape twice, and this
// route already receives every event type the Airwallex subscription is configured for
// (payment_intent.*, payout.transfer.*, global_account.*, etc.), most of which this pass never
// interprets at all — see AirwallexWebhookEvent's own doc comment.
export const rawAirwallexEventSchema = z.object({
  id: z.string(),
  name: z.string(),
  data: z.record(z.string(), z.unknown()),
});
export type RawAirwallexEvent = z.infer<typeof rawAirwallexEventSchema>;

// ---------- Admin reconciliation screen ----------

const RECONCILIATION_STATUSES = Object.values(ReconciliationStatus) as [ReconciliationStatus, ...ReconciliationStatus[]];
const reconciliationStatusEnum = z.enum(RECONCILIATION_STATUSES);

export const listReconciliationsQuerySchema = z.object({
  status: optionalString(reconciliationStatusEnum),
  investmentId: optionalString(z.string().uuid()),
  // "true" = only deposits an admin still has to place: status exception or mismatched (held aside, matched to
  // no investment). Narrows a status filter further. The admin dashboard's "deposits needing review" links here.
  needsReview: optionalString(z.literal("true")),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListReconciliationsQueryInput = z.infer<typeof listReconciliationsQuerySchema>;

export const reconciliationIdParamSchema = z.object({ id: z.string().uuid() });

// This body PROPOSES a match — it no longer applies one immediately (see CLAUDE.md's
// manual-match entry: this now raises a "reconciliation:manual_match" approval request that a
// DIFFERENT admin must confirm via POST /admin/approvals/:id/approve before the deposit posts).
// Deliberately just the target investmentId, nothing about amount/fees/reference, since all of
// that already exists on the reconciliation's own payment_transactions row and is what gets
// replayed through the exact same matching/funds-received path once confirmed.
export const resolveReconciliationSchema = z.object({
  investmentId: z.string().uuid(),
});
export type ResolveReconciliationInput = z.infer<typeof resolveReconciliationSchema>;

// Proposes taking a matched deposit back off its investment (before the investment activates). The
// note is required: it is kept on the reconciliation and shown to the approver.
export const unmatchReconciliationSchema = z.object({
  note: z.string().trim().min(3, "Say why this deposit is being taken back").max(2000),
});
export type UnmatchReconciliationInput = z.infer<typeof unmatchReconciliationSchema>;

// ---------- Response shapes ----------

const paymentDirectionEnum = z.enum(Object.values(PaymentDirection) as [PaymentDirection, ...PaymentDirection[]]);
const paymentMethodEnum = z.enum(Object.values(PaymentMethod) as [PaymentMethod, ...PaymentMethod[]]);
const paymentTransactionStatusEnum = z.enum(
  Object.values(PaymentTransactionStatus) as [PaymentTransactionStatus, ...PaymentTransactionStatus[]],
);
const reconciliationUnmatchedReasonEnum = z.enum(
  Object.values(ReconciliationUnmatchedReason) as [ReconciliationUnmatchedReason, ...ReconciliationUnmatchedReason[]],
);

export const paymentTransactionEntity = z.object({
  id: z.string().uuid(),
  direction: paymentDirectionEnum,
  method: paymentMethodEnum,
  internalRef: z.string().nullable(),
  airwallexRef: z.string().nullable(),
  payerReference: z.string().nullable().meta({ description: "What the payer typed in the transfer's reference field, exactly as the bank passed it on (null if nothing was sent). Distinct from airwallexRef, Airwallex's own deposit id." }),
  amount: z.string(),
  currency: z.string(),
  fees: z.string().nullable(),
  payerName: z.string().nullable(),
  status: paymentTransactionStatusEnum,
  createdAt: z.string(),
});

export const reconciliationEntity = z.object({
  id: z.string().uuid(),
  status: reconciliationStatusEnum,
  unmatchedReason: reconciliationUnmatchedReasonEnum.nullable(),
  investmentId: z.string().uuid().nullable(),
  notes: z.string().nullable(),
  resolvedBy: actorEntity.nullable(),
  reconciledAt: z.string().nullable(),
  // Set once this deposit is reversed by the bank (see CLAUDE.md's deposit-reversal entry) —
  // null until then, distinct from reconciledAt (which still reflects when this was originally
  // matched/resolved, if it ever was).
  reversedAt: z.string().nullable(),
  // Computed, not stored — the id of a currently-pending "reconciliation:manual_match" approval
  // request for this reconciliation, if one exists. Lets the admin screen show "a match has
  // already been proposed, awaiting a different admin's confirmation" instead of an admin
  // discovering that only by hitting the 409 themselves.
  pendingApprovalRequestId: z.string().uuid().nullable(),
  // Same, for a pending "reconciliation:unmatch" request (taking the deposit back off its investment).
  pendingUnmatchRequestId: z.string().uuid().nullable(),
  // Computed, not stored - the refund currently in force for this deposit (anything but rejected
  // or cancelled), if one exists. Its full detail is GET /admin/refunds/{id}.
  refund: z
    .object({
      id: z.string().uuid(),
      status: z.string(),
      sourceType: z.enum(["reconciliation", "investment", "overpayment"]).meta({
        description: "overpayment: only the excess of the investment this deposit funded is being returned, not the deposit as a whole.",
      }),
    })
    .nullable(),
  paymentTransaction: paymentTransactionEntity,
});

export const listReconciliationsResponseSchema = z.object({
  reconciliations: z.array(reconciliationEntity),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

export const reconciliationResponseSchema = z.object({ reconciliation: reconciliationEntity });

// ---------- Reverse reconciliation (payments/reverseReconciliation.ts) ----------

export const REVERSE_FINDING_KINDS = ["deposit_missing_here", "deposit_differs", "deposit_missing_there", "transfer_differs", "transfer_missing_there", "transfer_slow"] as const;

export const listReverseFindingsQuerySchema = z.object({
  status: z.enum(["open", "resolved", "all"]).default("open"),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListReverseFindingsQueryInput = z.infer<typeof listReverseFindingsQuerySchema>;

/** What a stuck record or a finding concerns on our side. A link that does not exist is null. */
export const recordLinksEntity = z
  .object({
    paymentTransactionId: z.string().uuid().nullable(),
    reconciliationId: z.string().uuid().nullable().meta({ description: "The deposit's reconciliation. GET /admin/payments/reconciliations/{id}." }),
    refundId: z.string().uuid().nullable().meta({ description: "The refund raised against this deposit (the one in force, else the newest), or the refund this transfer is sending. GET /admin/refunds/{id}." }),
    investmentId: z.string().uuid().nullable().meta({ description: "The investment the deposit is matched to, or the one the refund was raised for. GET /admin/investments/{id}." }),
    investmentRef: z.string().nullable().meta({ description: "That investment's reference (BX-...), so a screen can name it without another call." }),
    settlesType: z.enum(["investment", "payout", "withdrawal", "commission", "refund"]).nullable().meta({ description: "What the payment settles, as recorded on it: the investment a deposit was applied to, the refund an outgoing transfer is sending (payouts, withdrawals and commissions through the same field later). Null where the payment settles nothing yet (an unmatched deposit)." }),
    settlesId: z.string().uuid().nullable(),
  })
  .meta({ id: "RecordLinks", description: "What this record points at on our side, so a screen can link straight to it. Each is null where there is nothing to link to." });

const reverseFindingEntity = z.object({
  id: z.string().uuid(),
  kind: z.enum(REVERSE_FINDING_KINDS).meta({
    description:
      "deposit_missing_here: the bank has a deposit we have no record of. deposit_differs: both have it but amount, currency or state differ. deposit_missing_there: we recorded a deposit the bank does not have. transfer_differs: a transfer we sent is recorded differently at the bank (delivered while we wait, failed while we show it sent, amount differs, ...). transfer_missing_there: the bank has no record of a transfer we show as sent, completed, or unsent after an hour. transfer_slow: still in flight at the bank more than a week after we sent it.",
  }),
  status: z.enum(["open", "resolved"]),
  summary: z.string().meta({ description: "What is different, in plain words, ready to show." }),
  airwallexId: z.string().meta({ description: "The bank's deposit or transfer id (our own request id for a transfer the bank never recorded)." }),
  paymentTransactionId: z.string().uuid().nullable(),
  ourStatus: z.string().nullable(),
  airwallexStatus: z.string().nullable().meta({ description: "The bank's own status word; null when the bank has no record." }),
  ourAmount: z.string().nullable(),
  airwallexAmount: z.string().nullable(),
  currency: z.string().nullable(),
  firstFoundAt: z.string(),
  lastSeenAt: z.string(),
  resolvedAt: z.string().nullable(),
  links: recordLinksEntity,
});

export const reverseFindingsResponseSchema = z.object({
  openCount: z.number().int().meta({ description: "Open findings in all, whatever the filter." }),
  findings: z.array(reverseFindingEntity),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

// ---------- Stuck payment records (payments/stuckRecords.ts) ----------

const stuckReconciliationEntity = z.object({
  reconciliationId: z.string().uuid(),
  paymentTransactionId: z.string().uuid(),
  investmentId: z.string().uuid().nullable(),
  status: z.string(),
  amount: z.string(),
  currency: z.string(),
  createdAt: z.string(),
  links: recordLinksEntity,
});

export const stuckPaymentRecordsResponseSchema = z.object({
  checkedAt: z.string(),
  webhookEventMinimumAgeMinutes: z.number().int(),
  counts: z.object({
    webhookEvents: z.number().int(),
    paymentsWithoutReconciliation: z.number().int(),
    appliedWithoutPosting: z.number().int(),
    unmatchedWithoutHold: z.number().int(),
    reversalsBeforeDeposit: z.number().int(),
    total: z.number().int(),
  }),
  webhookEvents: z.array(
    z.object({
      id: z.string().uuid(),
      eventId: z.string(),
      eventName: z.string(),
      outcome: z.enum(["received", "failed"]),
      depositId: z.string().nullable(),
      errorClass: z.string().nullable(),
      errorMessage: z.string().nullable(),
      receivedAt: z.string(),
      links: recordLinksEntity,
    }),
  ),
  paymentsWithoutReconciliation: z.array(
    z.object({
      paymentTransactionId: z.string().uuid(),
      airwallexRef: z.string().nullable(),
      amount: z.string(),
      currency: z.string(),
      createdAt: z.string(),
      links: recordLinksEntity,
    }),
  ),
  appliedWithoutPosting: z.array(stuckReconciliationEntity),
  unmatchedWithoutHold: z.array(stuckReconciliationEntity),
  reversalsBeforeDeposit: z.array(
    z.object({
      id: z.string().uuid(),
      eventId: z.string(),
      depositId: z.string(),
      receivedAt: z.string(),
      paymentTransactionId: z.string().uuid(),
      amount: z.string(),
      currency: z.string(),
      links: recordLinksEntity,
    }),
  ),
});
