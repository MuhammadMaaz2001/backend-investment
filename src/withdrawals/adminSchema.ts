import { z } from "zod";
import { actorEntity } from "../lib/actors";
import { manualPaymentViewSchema, switchOptionsFields } from "../payments/manualView";
import { optionalString } from "../lib/zod";
import { investorHoldReasonField, INVESTOR_HOLD_REASONS } from "../lib/investorHoldReason";

// Slice 5: withdrawing a settled investment's principal. Admin only; the investor sees a one-word state in their maturity view.

export const WITHDRAWAL_STATUSES = ["pending_approval", "approved", "sent", "paid", "failed", "held", "rejected", "cancelled"] as const;
export const WITHDRAWAL_HOLD_REASONS = ["no_bank_account", "bank_details_incomplete", "bank_not_validated", "bank_details_refused", "bank_details_changed", "returned_by_bank", "compliance", "admin_hold"] as const;

export const withdrawalIdParamsSchema = z.object({ id: z.string().uuid() });

const moneyAmount = z.string().regex(/^\d+(\.\d{1,2})?$/, "Must be a valid amount");

export const raiseWithdrawalSchema = z.strictObject({
  amount: moneyAmount.optional().meta({
    description: "Optional. A withdrawal pays out everything that is left of the amount due after any part set aside for a reinvestment; if you send an amount it must equal that, and is refused (422, naming the amount left) otherwise.",
  }),
  note: optionalString(z.string().trim().min(1).max(1000)).meta({ description: "For the record. Optional." }),
});
export type RaiseWithdrawalInput = z.infer<typeof raiseWithdrawalSchema>;

export const noteSchema = z.strictObject({
  note: z.string().trim().min(1, "Say why").max(1000).meta({ description: "Why. Kept with the audit entry." }),
});
export type NoteInput = z.infer<typeof noteSchema>;

export const holdWithdrawalSchema = z.strictObject({
  investorReason: investorHoldReasonField,
  note: z.string().trim().min(1, "Say why").max(1000).meta({ description: "Why, for staff. Kept with the audit entry; never shown to the investor." }),
});
export type HoldWithdrawalInput = z.infer<typeof holdWithdrawalSchema>;

export const listWithdrawalsQuerySchema = z.object({
  status: z.enum([...WITHDRAWAL_STATUSES, "all"]).default("all"),
  investmentId: z.string().uuid().optional(),
  investorId: z.string().uuid().optional(),
  needsAttention: z.enum(["true", "false"]).optional().meta({ description: "true = failed (retry or cancel it) or held (release or cancel it): the dashboard's count is the size of this list." }),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListWithdrawalsQuery = z.infer<typeof listWithdrawalsQuerySchema>;

const money = z.string().meta({ description: "USD to two decimal places." });

export const withdrawalEntity = z
  .object({
    id: z.string().uuid(),
    status: z.enum(WITHDRAWAL_STATUSES).meta({
      description: "pending_approval -> approved (the money is set aside) -> sent (the bank has the transfer) -> paid. failed = needs an admin (retry or cancel); held = never sent, see heldReason; rejected / cancelled = closed.",
    }),
    investmentId: z.string().uuid(),
    internalRef: z.string(),
    settlementId: z.string().uuid(),
    investor: z.object({ id: z.string().uuid(), fullName: z.string(), rfid: z.string().nullable() }),
    amount: money,
    currency: z.string(),
    heldReason: z.enum(WITHDRAWAL_HOLD_REASONS).nullable(),
    heldReasonText: z.string().nullable().meta({ description: "The reason in plain words." }),
    heldNote: z.string().nullable(),
    heldInvestorReason: z.enum(INVESTOR_HOLD_REASONS).nullable().meta({ description: "The reason picked for the investor when a person held it; null for a hold the system placed." }),
    heldInvestorMessage: z.string().nullable().meta({ description: "The exact text the investor sees for this hold; null when they see nothing." }),
    heldBy: actorEntity.nullable(),
    heldAt: z.string().nullable(),
    heldBeforeApproval: z.boolean().meta({ description: "True when it was held while still waiting for its approval: nothing is set aside or queued, the approval cannot be given until it is released (release returns it to pending_approval), and it cannot be cancelled (reject or withdraw its approval request instead)." }),
    requestedBy: actorEntity.nullable(),
    approvalRequestId: z.string().uuid().nullable(),
    requestedDate: z.string().nullable(),
    approvedDate: z.string().nullable(),
    paidDate: z.string().nullable(),
    returnedAt: z.string().nullable().meta({ description: "When the bank sent a delivered transfer back." }),
    note: z.string().nullable(),
    payment: z
      .object({ id: z.string().uuid(), ...switchOptionsFields, paymentChannel: z.enum(["airwallex", "manual"]).meta({ description: "How this payment is made: through the bank network, or paid by hand and recorded (payments/manualPaid.ts)." }), manual: manualPaymentViewSchema.nullable().meta({ description: "What was recorded when it was paid by hand; null until then." }), status: z.string(), failureReason: z.string().nullable(), attempts: z.number().int(), submittedAt: z.string().nullable(), completedAt: z.string().nullable() })
      .nullable(),
    approvedDestination: z
      .object({ accountId: z.string().uuid(), detailsChangedAt: z.string().nullable(), accountReference: z.string().nullable() })
      .nullable()
      .meta({ description: "What the approver was shown of the destination: the account, when its details last changed, and the last four characters. Never an account number." }),
    destinationNow: z
      .object({
        accountId: z.string().uuid(),
        accountHolder: z.string(),
        bankName: z.string().nullable(),
        bankCountry: z.string().nullable(),
        accountReference: z.string().nullable(),
        validationStatus: z.string(),
        detailsChangedAt: z.string().nullable(),
      })
      .nullable()
      .meta({ description: "Only on the single withdrawal: where the investment's money would go right now, masked." }),
    createdAt: z.string(),
  })
  .meta({ id: "Withdrawal" });

export const withdrawalResponseSchema = z.object({ withdrawal: withdrawalEntity });
export const raiseWithdrawalResponseSchema = z.object({ withdrawal: withdrawalEntity, approvalRequestId: z.string().uuid() });
export const listWithdrawalsResponseSchema = z.object({ withdrawals: z.array(withdrawalEntity), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() });
