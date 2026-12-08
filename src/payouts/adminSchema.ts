import { z } from "zod";
import { optionalString } from "../lib/zod";
import { actorEntity } from "../lib/actors";
import { manualPaymentViewSchema, switchOptionsFields } from "../payments/manualView";
import { rfidFilterSchema } from "../investors/rfidFormat";
import { investorHoldReasonField, INVESTOR_HOLD_REASONS } from "../lib/investorHoldReason";
import { BRAND } from "../config/brand";

// ==========================================================
// Admin-facing payout endpoints: batches, lines, holds, the minimum payout, the sending switch and the "waiting for a
// profit period" read. ADMIN ONLY: nothing here, and nothing derived from it, may appear in an investor-facing
// response (tests/returns/investor-visibility.test.ts holds that, and tests/payouts/visibility.test.ts checks
// the new fields).
// ==========================================================

const HOLD_REASONS = [
  "no_bank_account",
  "bank_details_incomplete",
  "bank_not_validated",
  "bank_details_refused",
  "bank_details_changed",
  "returned_by_bank",
  "compliance",
  "compliance_hold",
  "admin_hold",
  "investment_not_payable",
  "amount_over_cap",
] as const;
const LINE_STATUSES = ["scheduled", "pending_approval", "approved", "sent", "paid", "failed", "held", "cancelled"] as const;
const BATCH_STATUSES = ["draft", "pending_approval", "approved", "rejected", "withdrawn"] as const;

export const idParamSchema = z.object({ id: z.string().uuid() });

export const raiseBatchSchema = z.strictObject({
  remarks: optionalString(z.string().trim().max(1000)),
});
export type RaiseBatchInput = z.infer<typeof raiseBatchSchema>;

const note = z.string().trim().min(5, "Say why (at least a few words)").max(1000);
export const holdLineSchema = z.strictObject({ investorReason: investorHoldReasonField, note });
export const releaseLineSchema = z.strictObject({ note });
export const requeueLineSchema = z.strictObject({ note });
export type NoteInput = z.infer<typeof releaseLineSchema>;
export type HoldLineInput = z.infer<typeof holdLineSchema>;

export const setMinimumPayoutSchema = z.strictObject({
  minimumPayout: z
    .string()
    .regex(/^\d{1,9}(\.\d{1,2})?$/, "Must be an amount such as 50 or 50.00")
    .meta({ description: `The smallest payout ${BRAND.company} sends, in US dollars. Below it an amount rolls into the investor's next payout; a final payout is always paid.` }),
});
export type SetMinimumPayoutInput = z.infer<typeof setMinimumPayoutSchema>;

export const setSendingSchema = z.strictObject({
  enabled: z.boolean(),
  reason: z.string().trim().min(5, "Say why").max(1000),
});
export type SetSendingInput = z.infer<typeof setSendingSchema>;

const pagination = { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) };

export const listBatchesQuerySchema = z.object({
  status: optionalString(z.enum(BATCH_STATUSES)),
  ...pagination,
});
export type ListBatchesQueryInput = z.infer<typeof listBatchesQuerySchema>;

export const listLinesQuerySchema = z.object({
  status: optionalString(z.enum(LINE_STATUSES)),
  heldReason: optionalString(z.enum(HOLD_REASONS)),
  batchId: optionalString(z.string().uuid()),
  investmentId: optionalString(z.string().uuid()),
  rfid: optionalString(rfidFilterSchema),
  needsAttention: optionalString(z.enum(["true", "false"])).meta({ description: "true = a payout that failed, or that the bank returned and nobody has released." }),
  ...pagination,
});
export type ListLinesQueryInput = z.infer<typeof listLinesQuerySchema>;

export const listWaitingQuerySchema = z.object({
  reason: optionalString(z.enum(["waiting_for_period", "below_minimum"])),
  packageId: optionalString(z.string().uuid()),
  ...pagination,
});
export type ListWaitingQueryInput = z.infer<typeof listWaitingQuerySchema>;

// ---------------------------------------------------------------- responses

const money = z.string();

const destinationEntity = z
  .object({
    accountHolder: z.string(),
    bankName: z.string().nullable(),
    bankCountry: z.string().nullable(),
    accountReference: z.string().nullable().meta({ description: "The last four characters of the account number or IBAN. A whole number is never returned." }),
    detailsChangedAt: z.string().nullable().meta({ description: "When the investor last changed these details, as they were when the line was built or the batch raised." }),
    detailsNote: z.string().nullable().meta({ description: "A plain sentence about how recently they changed, for the approver." }),
    changedSinceShown: z.boolean().meta({ description: "True when the investor's details are no longer the ones the approver was shown." }),
  })
  .nullable();

export const payoutLineEntity = z
  .object({
    id: z.string().uuid(),
    status: z.enum(LINE_STATUSES),
    batch: z.object({ id: z.string().uuid(), reference: z.string(), status: z.enum(BATCH_STATUSES) }).nullable(),
    investment: z.object({ id: z.string().uuid(), internalRef: z.string(), packageName: z.string(), payoutFrequency: z.string().nullable() }),
    investor: z.object({ id: z.string().uuid(), name: z.string(), email: z.string(), rfid: z.string().nullable() }),
    cadenceEnd: z.string(),
    isFinal: z.boolean(),
    coveredFrom: z.string(),
    coveredThrough: z.string(),
    grossAmount: money,
    taxWithheld: money,
    netAmount: money,
    currency: z.string(),
    heldReason: z.enum(HOLD_REASONS).nullable(),
    heldReasonText: z.string().nullable().meta({ description: "The reason in plain words, for an admin." }),
    heldNote: z.string().nullable(),
    heldInvestorReason: z.enum(INVESTOR_HOLD_REASONS).nullable().meta({ description: "The reason picked for the investor when a person held it; null for a hold the system placed." }),
    heldInvestorMessage: z.string().nullable().meta({ description: "The exact text the investor sees for this hold; null when they see nothing." }),
    heldBy: actorEntity.nullable(),
    heldAt: z.string().nullable(),
    returnedAt: z.string().nullable(),
    canRelease: z.boolean().meta({ description: "True for a hold a person must release (an admin's hold, a compliance hold, or a payout the bank returned). Other holds clear themselves at the next build." }),
    releaseRoles: z.array(z.string()).meta({ description: "The roles that may release this hold: compliance_hold = compliance_admin, admin, super_admin; admin_hold and returned_by_bank (which also needs the investor's bank details to pass a fresh check) = finance_admin, admin, super_admin. Empty when the hold clears itself." }),
    destination: destinationEntity,
    payment: z
      .object({ id: z.string().uuid(), ...switchOptionsFields, paymentChannel: z.enum(["airwallex", "manual"]).meta({ description: "How this payment is made: through the bank network, or paid by hand and recorded (payments/manualPaid.ts)." }), manual: manualPaymentViewSchema.nullable().meta({ description: "What was recorded when it was paid by hand; null until then." }), status: z.string(), failureReason: z.string().nullable(), airwallexTransferId: z.string().nullable(), submittedAt: z.string().nullable(), completedAt: z.string().nullable() })
      .nullable(),
    paidDate: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: "PayoutLine" });

export const payoutLineDetailEntity = payoutLineEntity
  .extend({
    distributions: z.array(
      z.object({ id: z.string().uuid(), periodStart: z.string(), periodEnd: z.string(), creditedAmount: money, packageName: z.string() }),
    ),
  })
  .meta({ id: "PayoutLineDetail" });

export const payoutLineResponseSchema = z.object({ payout: payoutLineDetailEntity });
export const payoutLineListResponseSchema = z.object({ payouts: z.array(payoutLineEntity), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() });

export const payoutBatchEntity = z
  .object({
    id: z.string().uuid(),
    reference: z.string(),
    status: z.enum(BATCH_STATUSES),
    asOfDate: z.string().meta({ description: "The UTC day the batch was built for: cadence ends before it are due." }),
    minimumPayout: money,
    buildSource: z.enum(["scheduled", "manual"]),
    builtBy: actorEntity.nullable(),
    approvalRequestId: z.string().uuid().nullable(),
    raisedBy: actorEntity.nullable(),
    raisedAt: z.string().nullable(),
    decidedAt: z.string().nullable(),
    createdAt: z.string(),
    counts: z.record(z.string(), z.number().int()).meta({ description: "How many lines are in each status." }),
    payableTotal: money.meta({ description: "The net amount of every line that is not held or cancelled." }),
    heldTotal: money,
  })
  .meta({ id: "PayoutBatch" });
export const payoutBatchDetailResponseSchema = z.object({ batch: payoutBatchEntity, lines: z.array(payoutLineEntity) });
export const payoutBatchListResponseSchema = z.object({ batches: z.array(payoutBatchEntity), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() });

export const buildBatchResponseSchema = z.object({
  batch: payoutBatchEntity.nullable().meta({ description: "The open draft after the run; null when nothing was due and there is no draft." }),
  result: z.object({
    linesCreated: z.number().int(),
    linesUpdated: z.number().int(),
    newlyHeld: z.number().int(),
    belowMinimum: z.number().int().meta({ description: "Investments whose credited amount is under the minimum: nothing was built, it rolls into their next payout." }),
    waitingForPeriod: z.number().int().meta({ description: "Investments that are due but have no published profit period covering the window." }),
  }),
});

export const raiseBatchResponseSchema = z.object({
  batchId: z.string().uuid(),
  approvalRequest: z.object({ id: z.string().uuid(), status: z.string(), directBySuperAdmin: z.boolean() }),
});

export const payoutSettingsResponseSchema = z
  .object({
    minimumPayout: money,
    minimumPayoutIsDefault: z.boolean(),
    sendingEnabled: z.boolean().meta({ description: "While false, approved payouts wait unsent. The default is on outside production and off in production until the super admin turns it on." }),
    sendingEnabledIsDefault: z.boolean(),
    updatedAt: z.string().nullable(),
    updatedBy: actorEntity.nullable(),
  })
  .meta({ id: "PayoutSettings" });

export const waitingResponseSchema = z.object({
  investments: z.array(
    z.object({
      investmentId: z.string().uuid(),
      internalRef: z.string(),
      investor: z.object({ id: z.string().uuid(), name: z.string(), rfid: z.string().nullable() }),
      package: z.object({ id: z.string().uuid(), name: z.string() }),
      payoutFrequency: z.string(),
      reason: z.enum(["waiting_for_period", "below_minimum"]),
      cadenceEnd: z.string(),
      isFinal: z.boolean(),
      coveredFrom: z.string(),
      firstUncoveredDay: z.string().nullable().meta({ description: "For waiting_for_period: the first day in the window no published profit period covers." }),
      creditedUnpaid: money.meta({ description: "Credited to the investment and not yet paid." }),
    }),
  ),
  packages: z.array(z.object({ packageId: z.string().uuid(), name: z.string(), investments: z.number().int(), firstUncoveredDay: z.string().nullable() })),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});
